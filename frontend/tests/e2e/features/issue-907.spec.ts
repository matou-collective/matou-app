import { test, expect, Page } from './fixtures';
import { loginAs, jsonSessionHeaders } from '../utils/signed-auth';

// Feature (#907): a (sub-)contribution's assignee profile picture must NOT show
// next to its status until the work has actually been assigned. A contribution
// can carry a populated `assigned_contributor_id` while still only `confirmed`
// (a sub inherits its parent's contributor at creation). Showing that avatar
// next to a `confirmed` badge is misleading — it implies someone is doing the
// work when nobody has been offered it or accepted it. The avatar must appear
// only once the status reaches `assigned` (or a later/terminal status).
//
// Seeding goes through the backend API as the admin (lead + steward): a plan
// with one milestone and one contribution inside it. We set the contribution's
// assignee id and drive its status directly via the transition endpoint —
// first `confirmed` (avatar hidden), then `assigned` (avatar shown).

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

/** Seed a project + plan + milestone with one contribution in the milestone.
 *  Returns the contribution id. The contribution is left with a populated
 *  assignee id but status `confirmed` — the misleading state from #907. */
async function seed(aid: string, projectTitle: string, taskTitle: string): Promise<string> {
  const proj = await api(aid, 'POST', '/projects', {
    title: projectTitle,
    description: 'Seeded by issue-907 feature spec.',
    created_by: aid,
  });
  const plan = await api(aid, 'POST', '/implementation-plans', {
    project_id: proj.id,
    total_budget: '100',
    project_lead: aid,
    project_steward_id: aid,
  });
  const planWithMs = await api(aid, 'POST', `/implementation-plans/${plan.id}/milestones`, {
    title: 'Milestone one',
    duration: '1 week',
  });
  const milestoneId = (planWithMs.milestones ?? planWithMs.Milestones)[0].milestone_id;

  const contribution = await api(aid, 'POST', '/contributions', {
    project_id: proj.id,
    milestone_id: milestoneId,
    title: taskTitle,
    description: 'A contribution whose assignee is inherited before assignment.',
    contribution_type: 'task',
    priority: 'medium',
    created_by: aid,
    objectives: ['demonstrate the avatar gate'],
    deliverables: ['a deliverable'],
    acceptance_criteria: ['no avatar until assigned'],
  });

  // Populate the assignee id (as a sub-contribution would inherit it) …
  await api(aid, 'PUT', `/contributions/${contribution.id}`, {
    assigned_contributor_id: aid,
  });
  // … but leave the work only `confirmed` — nobody has accepted it yet.
  await api(aid, 'POST', `/contributions/${contribution.id}/transition`, { status: 'confirmed' });

  return contribution.id as string;
}

async function openMilestone(page: Page, projectTitle: string, milestoneTitle: string) {
  await page.getByRole('button', { name: /enter community/i }).click({ timeout: 15_000 }).catch(() => {});
  await page.getByRole('button', { name: 'Projects' }).click();
  const projectCard = page.locator('.project-card', { hasText: projectTitle }).first();
  await expect(projectCard).toBeVisible({ timeout: 30_000 });
  await projectCard.click();
  await expect(page).toHaveURL(/\/dashboard\/projects\//, { timeout: 15_000 });

  // Expand the milestone so its compact contribution cards render.
  const milestone = page.locator('.milestone-card', { hasText: milestoneTitle }).first();
  await expect(milestone).toBeVisible({ timeout: 30_000 });
  await milestone.locator('.milestone-header').click();
  return milestone;
}

test.describe('sub-contribution assignee avatar gate (#907)', () => {
  test('the assignee avatar is hidden until the contribution is assigned', async ({ adminPage, snap }) => {
    test.setTimeout(300_000);
    const aid = await adminAid();
    await loginAs(adminPage);

    const runTag = Date.now().toString(36);
    const projectTitle = `Avatar Gate Project ${runTag}`;
    const taskTitle = `Inherited-assignee task ${runTag}`;
    const contributionId = await seed(aid, projectTitle, taskTitle);

    const milestone = await openMilestone(adminPage, projectTitle, 'Milestone one');

    // The confirmed contribution's compact card renders its status badge but
    // NO assignee avatar, even though assigned_contributor_id is populated.
    const card = milestone.locator('.contribution-compact', { hasText: taskTitle }).first();
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(card.locator('.user-avatar')).toHaveCount(0);
    await snap(adminPage, 'confirmed-no-avatar');

    // Move the contribution to `assigned` — now the avatar is shown.
    await api(aid, 'POST', `/contributions/${contributionId}/transition`, { status: 'assigned' });
    await adminPage.reload();

    const assignedMilestone = adminPage.locator('.milestone-card', { hasText: 'Milestone one' }).first();
    await assignedMilestone.locator('.milestone-header').click();
    const assignedCard = assignedMilestone.locator('.contribution-compact', { hasText: taskTitle }).first();
    await expect(assignedCard).toBeVisible({ timeout: 30_000 });
    await expect(assignedCard.locator('.user-avatar')).toHaveCount(1);
    await snap(adminPage, 'assigned-shows-avatar');
  });
});
