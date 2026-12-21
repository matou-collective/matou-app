import { test, expect, Page } from './fixtures';

// #909 — "archiving takes long": the confirm-archive dialog kept spinning long
// after the contribution had already been archived, because its loading spinner
// was bound to a full plan/contributions refetch that ran AFTER the archive
// request, rather than to the archive request itself.
//
// This feature spec archives a contribution through the UI and shows that the
// confirm dialog closes promptly (no lingering spinner) and the contribution
// lands in the "Archived contributions" list.
//
// Seeding goes through the backend API as the admin: a project with a plan, a
// milestone and one (non-archived) contribution.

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
    headers: { 'Content-Type': 'application/json', 'X-User-AID': aid },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

async function seedContribution(aid: string, projectTitle: string, taskTitle: string) {
  const proj = await api(aid, 'POST', '/projects', {
    title: projectTitle,
    description: 'Seeded by issue-909 feature spec.',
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
  const contrib = await api(aid, 'POST', '/contributions', {
    project_id: proj.id,
    milestone_id: milestoneId,
    title: taskTitle,
    description: 'Will be archived from the UI.',
    contribution_type: 'task',
    priority: 'medium',
    created_by: aid,
    objectives: ['get archived'],
    deliverables: ['a deliverable'],
    acceptance_criteria: ['disappears from the active list'],
  });
  return { projectId: proj.id as string, contribId: contrib.id as string };
}

async function openProject(page: Page, projectTitle: string) {
  await page.getByRole('button', { name: /enter community/i }).click({ timeout: 15_000 }).catch(() => {});
  await page.getByRole('button', { name: 'Projects' }).click();
  const projectCard = page.locator('.project-card', { hasText: projectTitle }).first();
  await expect(projectCard).toBeVisible({ timeout: 30_000 });
  await projectCard.click();
  await expect(page).toHaveURL(/\/dashboard\/projects\//, { timeout: 15_000 });
}

test.describe('archiving a contribution is prompt (#909)', () => {
  test('the confirm dialog closes as soon as the archive succeeds and the card moves to the archived list', async ({
    adminPage,
    snap,
  }) => {
    test.setTimeout(300_000);
    const aid = await adminAid();
    const runTag = Date.now().toString(36);
    const projectTitle = `Archive Latency ${runTag}`;
    const taskTitle = `Task to archive ${runTag}`;
    const { contribId } = await seedContribution(aid, projectTitle, taskTitle);

    await openProject(adminPage, projectTitle);

    // The seeded contribution is visible in the plan.
    await expect(adminPage.getByText(taskTitle).first()).toBeVisible({ timeout: 30_000 });
    await snap(adminPage, 'contribution-in-plan');

    // Open the contribution detail, then the edit form, then its Danger Zone
    // archive action — the path a lead/steward takes to archive a contribution.
    await adminPage.getByText(taskTitle).first().click();
    // The detail dialog's edit control is an icon-only button; its text lives in
    // a hidden tooltip, so match it by class as the other specs do.
    await adminPage.locator('.title-edit-btn').first().click();
    await adminPage.getByRole('button', { name: /delete contribution/i }).click();

    // The confirm-archive dialog is up.
    const confirmDialog = adminPage.locator('.archive-dialog');
    await expect(confirmDialog).toBeVisible({ timeout: 15_000 });
    await snap(adminPage, 'confirm-archive-dialog');

    await confirmDialog.getByRole('button', { name: 'Archive', exact: true }).click();

    // The regression this fixes: the dialog kept spinning well after the archive
    // had already happened. It must now close promptly.
    await expect(confirmDialog).toHaveCount(0, { timeout: 15_000 });

    // The contribution lands in the Archived contributions list.
    const archived = adminPage.getByTestId('archived-contributions');
    await expect(archived).toBeVisible({ timeout: 30_000 });
    await expect(archived.getByText(taskTitle)).toBeVisible();
    await snap(adminPage, 'contribution-archived');

    const after = await api(aid, 'GET', `/contributions/${contribId}`);
    expect(after.status).toBe('archived');
  });
});
