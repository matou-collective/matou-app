import { test, expect, Page } from './fixtures';
import { loginAs, jsonSessionHeaders } from '../utils/signed-auth';

// Feature (#914): editing a contribution while a *previous* contribution's save
// is still updating in the background must not close the form the user has since
// opened. The reporter edited one contribution, opened another to edit while the
// first was still saving, and the second form slammed shut when the first save
// resolved — losing the unsaved edits.
//
// Root cause: onContributionSave awaited several network round-trips and then
// unconditionally closed the edit dialog + cleared `editingContribution`. If the
// user opened the edit form for a different contribution meanwhile, the resolving
// save closed THAT form. The fix captures the id the save is for and only closes
// the form when it is still editing that same contribution.
//
// Seeding: standing up a project+plan+contributions through the UI is the whole
// lifecycle, so we drive the backend API as the admin to seed two top-level
// contributions quickly, then exercise the concurrent-edit UI. We deliberately
// delay the first contribution's update response so the second edit is reliably
// opened while the first save is still in flight.

const API = 'http://localhost:9080/api/v1';

async function adminAid(): Promise<string> {
  const res = await fetch(`${API}/identity`);
  const body = await res.json();
  if (!body?.aid) throw new Error(`admin backend has no identity: ${JSON.stringify(body)}`);
  return body.aid as string;
}

async function api(aid: string, method: string, route: string, body?: unknown) {
  const res = await fetch(`${API}${route}`, {
    method,
    headers: jsonSessionHeaders(aid),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} → ${res.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

// Stand up project → plan → milestone → two top-level contributions, leaving the
// plan unsigned so the lead can still edit its contributions.
async function seedTwoContributions(
  aid: string,
  projectTitle: string,
  titleA: string,
  titleB: string,
): Promise<{ idA: string }> {
  const proj = await api(aid, 'POST', '/projects', {
    title: projectTitle,
    description: 'Seeded by issue-914 feature spec to demo concurrent contribution edits.',
    created_by: aid,
  });
  const plan = await api(aid, 'POST', '/implementation-plans', {
    project_id: proj.id,
    total_budget: '100',
    project_lead: aid,
    project_steward_id: aid,
  });
  const planWithMs = await api(aid, 'POST', `/implementation-plans/${plan.id}/milestones`, {
    title: 'Only milestone',
    duration: '1 week',
  });
  const milestoneId = (planWithMs.milestones ?? planWithMs.Milestones)[0].milestone_id;

  const common = (title: string) => ({
    project_id: proj.id,
    milestone_id: milestoneId,
    title,
    description: `${title} — body.`,
    contribution_type: 'task',
    priority: 'medium',
    created_by: aid,
    objectives: ['do the work'],
    deliverables: ['a result'],
    acceptance_criteria: ['done'],
    deadline: '2027-01-01',
  });
  const a = await api(aid, 'POST', '/contributions', common(titleA));
  await api(aid, 'POST', '/contributions', common(titleB));

  return { idA: a.id as string };
}

async function openProject(page: Page, projectTitle: string) {
  const enterBtn = page.getByRole('button', { name: /enter community/i });
  await enterBtn.click({ timeout: 15_000 }).catch(() => {});
  await page.getByRole('button', { name: 'Projects' }).click();

  const projectCard = page.locator('.project-card', { hasText: projectTitle }).first();
  await expect(projectCard).toBeVisible({ timeout: 30_000 });
  await projectCard.click();
  await expect(page).toHaveURL(/\/dashboard\/projects\//, { timeout: 15_000 });

  // Expand the milestone if its contributions are collapsed.
  const firstCard = page.locator('.contribution-compact').first();
  if (!(await firstCard.isVisible().catch(() => false))) {
    await page.locator('.milestone-header').first().click().catch(() => {});
  }
  await expect(firstCard).toBeVisible({ timeout: 15_000 });
}

// Open a contribution's edit form: click its compact card → detail dialog → the
// title's edit (pencil) button → the Edit Contribution form.
async function openEditForm(page: Page, contribTitle: string) {
  await page.locator('.contribution-compact').filter({ hasText: contribTitle }).first().click();
  const detail = page.locator('.q-dialog').filter({ hasText: contribTitle });
  await expect(detail.first()).toBeVisible({ timeout: 10_000 });
  await detail.locator('.title-edit-btn').first().click();
  const editForm = page.locator('.q-dialog').filter({ hasText: 'Edit Contribution' });
  await expect(editForm).toBeVisible({ timeout: 10_000 });
  return editForm;
}

test.describe('concurrent contribution edit keeps the second form open (#914)', () => {
  test('a background save for one contribution does not close the edit form of another', async ({
    adminPage,
    snap,
  }) => {
    test.setTimeout(300_000);
    const aid = await adminAid();
    await loginAs(adminPage); // signed-auth session so API calls act as the admin

    const runTag = Date.now().toString(36);
    const projectTitle = `Concurrent Edit Project ${runTag}`;
    const titleA = `First contribution ${runTag}`;
    const titleB = `Second contribution ${runTag}`;
    const editedA = `${titleA} (saved)`;
    const editedB = `${titleB} (still editing)`;
    const { idA } = await seedTwoContributions(aid, projectTitle, titleA, titleB);

    await openProject(adminPage, projectTitle);

    // Delay the FIRST contribution's update (PUT) so its save stays in flight
    // long enough for us to open the second edit form while it runs.
    await adminPage.route(`**/api/v1/contributions/${idA}`, async (route) => {
      if (route.request().method() === 'PUT') {
        await new Promise((r) => setTimeout(r, 4000));
      }
      await route.continue();
    });

    // Edit contribution A and save. The edit form self-closes optimistically,
    // but the save handler keeps running against the delayed PUT.
    let editForm = await openEditForm(adminPage, titleA);
    await editForm.getByLabel('Title *').fill(editedA);
    await snap(adminPage, 'first-contribution-edit');
    await editForm.getByRole('button', { name: /Save Changes/i }).click();

    // While A's save is in flight, open contribution B's edit form and change it.
    editForm = await openEditForm(adminPage, titleB);
    await editForm.getByLabel('Title *').fill(editedB);
    await snap(adminPage, 'second-contribution-edit-while-first-saves');

    // A's save resolves — success notification fires for the completed save.
    await expect(adminPage.getByText(/Contribution updated/i)).toBeVisible({ timeout: 15_000 });

    // The regression would close B's form here. It must stay open with the
    // user's unsaved edit preserved.
    await expect(editForm).toBeVisible({ timeout: 5_000 });
    await expect(editForm.getByLabel('Title *')).toHaveValue(editedB);
    await snap(adminPage, 'second-form-still-open-after-first-save');
  });
});
