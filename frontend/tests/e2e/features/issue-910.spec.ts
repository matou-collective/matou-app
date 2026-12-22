import { test, expect, Page } from './fixtures';
import { loginAs, jsonSessionHeaders } from '../utils/signed-auth';

// Feature (#910): approving a sub-contribution must flip its status badge to
// Confirmed (or Assigned) PROMPTLY in the UI — both in the parent's detail
// dialog sub-list and in the milestone compact card's sub-row — instead of
// staying stale "for a while" until the slow any-sync peer event lands.
//
// Two fixes make it prompt:
//   1. The approve-sub backend handler now broadcasts an SSE event (like
//      confirm/offer), so the project page refetches at once.
//   2. The approveSub store action's optimistic patch now reaches the
//      projects-store project-contributions list — the collection these badges
//      actually render from — so the badge flips immediately on the response,
//      not only after a refetch that can race a not-yet-consistent peer read.
//
// Seeding mirrors #800: drive the backend API as admin to stand up a plan with
// an unassigned parent + sub quickly, then approve the sub through the UI.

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

// Project → plan → milestone → unassigned parent → unassigned sub. Left
// unassigned so the approved sub lands in Confirmed; plan left unsigned so the
// lead can still approve sub-contributions.
async function seedPlanWithUnassignedSub(
  aid: string,
  projectTitle: string,
  parentTitle: string,
  subTitle: string,
): Promise<void> {
  const proj = await api(aid, 'POST', '/projects', {
    title: projectTitle,
    description: 'Seeded by issue-910 feature spec to demo prompt sub-approval.',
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
    description: 'Parent contribution with one unassigned sub.',
    contribution_type: 'task',
    priority: 'medium',
    created_by: aid,
    objectives: ['coordinate the work'],
    deliverables: ['a completed parent'],
    acceptance_criteria: ['parent done'],
    deadline: '2027-01-01',
  });

  await api(aid, 'POST', '/contributions', {
    project_id: proj.id,
    milestone_id: milestoneId,
    parent_contribution: parent.id,
    title: subTitle,
    description: 'Sub-contribution with no assignee — approval must land it in confirmed promptly.',
    contribution_type: 'task',
    priority: 'medium',
    created_by: aid,
    objectives: ['do the sub work'],
    deliverables: ['a completed sub'],
    acceptance_criteria: ['sub done'],
    deadline: '2027-01-01',
  });
}

async function openProject(page: Page, projectTitle: string) {
  const enterBtn = page.getByRole('button', { name: /enter community/i });
  await enterBtn.click({ timeout: 15_000 }).catch(() => {});
  await page.getByRole('button', { name: 'Projects' }).click();

  const projectCard = page.locator('.project-card', { hasText: projectTitle }).first();
  await expect(projectCard).toBeVisible({ timeout: 30_000 });
  await projectCard.click();
  await expect(page).toHaveURL(/\/dashboard\/projects\//, { timeout: 15_000 });
}

test.describe('approving a sub-contribution updates to confirmed promptly (#910)', () => {
  test('sub badge flips to Confirmed in the detail dialog and the milestone sub-row', async ({
    adminPage,
    snap,
  }) => {
    test.setTimeout(300_000);
    const aid = await adminAid();
    await loginAs(adminPage); // signed-auth session so API calls act as the admin

    const runTag = Date.now().toString(36);
    const projectTitle = `Prompt Sub Project ${runTag}`;
    const parentTitle = `Coordinate hapu liaison ${runTag}`;
    const subTitle = `Draft consultation flyer ${runTag}`;
    await seedPlanWithUnassignedSub(aid, projectTitle, parentTitle, subTitle);

    await openProject(adminPage, projectTitle);

    // Open the parent's detail dialog and find the sub in Created status.
    const parentCard = adminPage.locator('.contribution-compact').filter({ hasText: parentTitle });
    if (!(await parentCard.first().isVisible().catch(() => false))) {
      await adminPage.locator('.milestone-header').first().click().catch(() => {});
    }
    await expect(parentCard.first()).toBeVisible({ timeout: 15_000 });
    await parentCard.first().click();

    const dialog = adminPage.locator('.q-dialog');
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    const subItem = dialog.locator('.sub-item').filter({ hasText: subTitle }).first();
    await expect(subItem).toBeVisible({ timeout: 15_000 });
    await expect(subItem.locator('.status-badge')).toHaveText('Created');
    await snap(adminPage, 'sub-created-before-approval');

    // Approve it. The badge in the dialog must flip to Confirmed promptly
    // (optimistic patch, not a delayed peer refresh).
    await subItem.getByRole('button', { name: 'Approve' }).click();
    await expect(adminPage.getByText('Sub-contribution approved!', { exact: true })).toBeVisible({
      timeout: 10_000,
    });
    const approvedSub = dialog.locator('.sub-item').filter({ hasText: subTitle }).first();
    await expect(approvedSub.locator('.status-badge')).toHaveText('Confirmed', { timeout: 10_000 });
    await snap(adminPage, 'sub-confirmed-in-dialog');

    // Close the dialog and confirm the milestone compact card's sub-row reflects
    // the new status too — the other surface the badge renders from.
    await adminPage.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0, { timeout: 10_000 });

    const parentCompact = adminPage
      .locator('.contribution-compact')
      .filter({ hasText: parentTitle })
      .first();
    await expect(parentCompact).toBeVisible({ timeout: 15_000 });
    const subToggle = parentCompact.locator('.sub-toggle').first();
    await expect(subToggle).toBeVisible({ timeout: 10_000 });
    await subToggle.click();

    const subRow = parentCompact
      .locator('.sub-list .contribution-compact')
      .filter({ hasText: subTitle })
      .first();
    await expect(subRow).toBeVisible({ timeout: 10_000 });
    await expect(subRow.locator('.status-badge').first()).toHaveText('Confirmed', {
      timeout: 10_000,
    });
    await snap(adminPage, 'sub-confirmed-in-milestone-card');
  });
});
