import { test, expect, Page } from './fixtures';
import { loginAs, jsonSessionHeaders } from '../utils/signed-auth';

// Feature (#913): the Edit Contribution dialog is a single, persistently
// mounted instance reused across contributions. Opening the edit form for one
// sub-contribution after having opened it for another used to show the FIRST
// contribution's data — the form only re-seeded on the dialog's open/close
// transition, not when the bound contribution changed. The reporter opened a
// sub-contribution assigned to her and saw a previously-edited one's values.
//
// This drives the real plan UI: seed a parent with two sub-contributions A and
// B, open A's edit form (shows A), then open B's edit form and assert it shows
// B's title and objectives — not A's stale values.
//
// Seeding mirrors issue-751: the UI path to a parent-with-subs inside a plan is
// the whole project lifecycle, so we drive the backend API as the admin to
// stand one up quickly, then exercise the edit UI.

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

// Stand up project → plan → milestone → parent contribution → two subs,
// leaving the plan unsigned so the lead can still edit its contributions.
async function seedPlanWithTwoSubs(
  aid: string,
  projectTitle: string,
  parentTitle: string,
  subA: { title: string; objective: string },
  subB: { title: string; objective: string },
): Promise<void> {
  const proj = await api(aid, 'POST', '/projects', {
    title: projectTitle,
    description: 'Seeded by issue-913 feature spec to demo per-contribution edit seeding.',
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

  const parent = await api(aid, 'POST', '/contributions', {
    project_id: proj.id,
    milestone_id: milestoneId,
    title: parentTitle,
    description: 'Parent contribution with two subs.',
    contribution_type: 'task',
    priority: 'medium',
    created_by: aid,
    objectives: ['coordinate the work'],
    deliverables: ['a completed parent'],
    acceptance_criteria: ['parent done'],
    deadline: '2027-01-01',
  });

  for (const sub of [subA, subB]) {
    await api(aid, 'POST', '/contributions', {
      project_id: proj.id,
      milestone_id: milestoneId,
      parent_contribution: parent.id,
      title: sub.title,
      description: `Sub-contribution: ${sub.title}.`,
      contribution_type: 'task',
      priority: 'medium',
      created_by: aid,
      objectives: [sub.objective],
      deliverables: ['a completed sub'],
      acceptance_criteria: ['sub done'],
      deadline: '2027-01-01',
    });
  }
}

async function openParentContributionDetail(page: Page, projectTitle: string, parentTitle: string) {
  const enterBtn = page.getByRole('button', { name: /enter community/i });
  await enterBtn.click({ timeout: 15_000 }).catch(() => {});
  await page.getByRole('button', { name: 'Projects' }).click();

  const projectCard = page.locator('.project-card', { hasText: projectTitle }).first();
  await expect(projectCard).toBeVisible({ timeout: 30_000 });
  await projectCard.click();
  await expect(page).toHaveURL(/\/dashboard\/projects\//, { timeout: 15_000 });

  const parentCard = page.locator('.contribution-compact').filter({ hasText: parentTitle });
  if (!(await parentCard.first().isVisible().catch(() => false))) {
    await page.locator('.milestone-header').first().click().catch(() => {});
  }
  await expect(parentCard.first()).toBeVisible({ timeout: 15_000 });
  await parentCard.first().click();
  await expect(page.locator('.q-dialog')).toBeVisible({ timeout: 10_000 });
}

// Open the edit form for the sub-contribution with the given title from the
// parent detail dialog's sub-list pencil button.
async function openSubEdit(page: Page, subTitle: string) {
  const dialog = page.locator('.q-dialog');
  const subItem = dialog.locator('.sub-item').filter({ hasText: subTitle });
  await expect(subItem.first()).toBeVisible({ timeout: 15_000 });
  // Click the Edit pencil specifically (icon="edit" → material-icons ligature
  // "edit"), NOT the sibling "Promote" button (icon="upgrade") in the same row.
  await subItem
    .first()
    .locator('button')
    .filter({ has: page.locator('.q-icon', { hasText: /^edit$/ }) })
    .first()
    .click();
  const editForm = page.locator('.q-dialog').filter({ hasText: 'Edit Contribution' });
  await expect(editForm).toBeVisible({ timeout: 10_000 });
  return editForm;
}

test.describe('Edit Contribution dialog shows the contribution just opened (#913)', () => {
  test('opening a second sub-contribution to edit shows ITS data, not the previously-opened one', async ({
    adminPage,
    snap,
  }) => {
    test.setTimeout(300_000);
    const aid = await adminAid();
    await loginAs(adminPage); // signed-auth session so API calls act as the admin

    const runTag = Date.now().toString(36);
    const projectTitle = `Edit Seed Project ${runTag}`;
    const parentTitle = `Coordinate hapu liaison ${runTag}`;
    const subA = { title: `Draft consultation flyer ${runTag}`, objective: `Flyer objective ${runTag}` };
    const subB = { title: `Book the wharenui ${runTag}`, objective: `Venue objective ${runTag}` };
    await seedPlanWithTwoSubs(aid, projectTitle, parentTitle, subA, subB);

    await openParentContributionDetail(adminPage, projectTitle, parentTitle);

    // Open sub A's edit form — it shows A's title and objective.
    const editA = await openSubEdit(adminPage, subA.title);
    await expect(editA.getByLabel('Title *')).toHaveValue(subA.title, { timeout: 10_000 });
    await expect(editA.getByLabel('Objective 1')).toHaveValue(subA.objective);
    await snap(adminPage, 'edit-form-sub-a');

    // Dismiss the form without saving, returning to the parent detail dialog.
    await editA.getByRole('button', { name: /Cancel/i }).click();
    await expect(adminPage.locator('.q-dialog').filter({ hasText: 'Edit Contribution' })).toHaveCount(0, {
      timeout: 10_000,
    });

    // Now open sub B's edit form — it must show B's data, not A's stale values.
    const editB = await openSubEdit(adminPage, subB.title);
    await expect(editB.getByLabel('Title *')).toHaveValue(subB.title, { timeout: 10_000 });
    await expect(editB.getByLabel('Objective 1')).toHaveValue(subB.objective);
    await expect(editB.getByLabel('Title *')).not.toHaveValue(subA.title);
    await snap(adminPage, 'edit-form-sub-b-not-stale');
  });
});
