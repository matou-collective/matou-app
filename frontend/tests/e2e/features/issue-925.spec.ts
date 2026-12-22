import { test, expect } from './fixtures';

// Feature (#925): the milestone card distinguishes an ESTIMATED budget from the
// ACTUAL spend.
//
// Before, the card showed a pill labelled "Actual" whose value was a client-side
// sum of each contribution's free-text budget *estimate* — a projection, not
// recorded spend. The fix relabels that estimate-sum pill "Estimated" and adds a
// genuinely-actual "Actual" pill that reads `milestone.actual_cost`, the backend
// aggregate of the Actual Cost amounts contributors submit with their evidence
// (Service.recomputeMilestoneActualCost).
//
// Seeding drives the backend API directly (as the admin): create a project with
// an implementation plan and a milestone, add one contribution carrying a budget
// ESTIMATE, confirm + assign it to the admin, then submit evidence with a
// different ACTUAL cost. The milestone's estimate sum and actual aggregate then
// differ, so the two pills are visibly distinct on the card.

const API = 'http://localhost:9080/api/v1';

const ESTIMATE = 300; // the contribution's free-text budget estimate
const ACTUAL = 420; // the Actual Cost submitted with evidence (differs on purpose)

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
  if (!res.ok) throw new Error(`${method} ${route} → ${res.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

async function seedMilestoneWithEvidence(aid: string, projectTitle: string): Promise<void> {
  const proj = await api(aid, 'POST', '/projects', {
    title: projectTitle,
    description: 'Seeded by issue-925 feature spec to demo estimated vs actual.',
    created_by: aid,
  });
  const plan = await api(aid, 'POST', '/implementation-plans', {
    project_id: proj.id,
    total_budget: '1000',
    project_lead: aid,
    project_steward_id: aid,
  });
  const planWithMs = await api(aid, 'POST', `/implementation-plans/${plan.id}/milestones`, {
    title: 'Weaving the panels',
    duration: '2 weeks',
    budget_allocation: 1000,
  });
  const milestoneId = (planWithMs.milestones ?? planWithMs.Milestones)[0].milestone_id;

  const contrib = await api(aid, 'POST', '/contributions', {
    project_id: proj.id,
    milestone_id: milestoneId,
    title: 'Weave the korowai',
    description: 'A budgeted contribution.',
    contribution_type: 'task',
    priority: 'medium',
    created_by: aid,
    budget: String(ESTIMATE),
    objectives: ['demonstrate estimated vs actual'],
    deliverables: ['a finished korowai'],
    acceptance_criteria: ['evidence submitted with an actual cost'],
    deadline: '2027-01-01',
  });

  // Walk it to a state that accepts evidence, then submit an ACTUAL cost that
  // differs from the estimate so the two milestone figures diverge.
  await api(aid, 'POST', `/contributions/${contrib.id}/confirm`);
  await api(aid, 'POST', `/contributions/${contrib.id}/assign`, { user_id: aid });
  await api(aid, 'POST', `/contributions/${contrib.id}/submit-evidence`, {
    completion_notes: 'Korowai complete.',
    actual_cost: ACTUAL,
  });
}

test.describe('milestone card: estimated vs actual budget (#925)', () => {
  test('the Actual pill reflects submitted evidence, not the estimate sum', async ({
    adminPage,
    snap,
  }) => {
    test.setTimeout(300_000);
    const aid = await adminAid();

    const runTag = Date.now().toString(36);
    const projectTitle = `Harakeke Project ${runTag}`;
    await seedMilestoneWithEvidence(aid, projectTitle);

    // Past the welcome splash (if showing) and into Projects.
    const enterBtn = adminPage.getByRole('button', { name: /enter community/i });
    await enterBtn.click({ timeout: 15_000 }).catch(() => {});
    await adminPage.getByRole('button', { name: 'Projects' }).click();

    // Open the seeded project — its implementation plan renders the milestone card.
    const projectCard = adminPage.locator('.project-card', { hasText: projectTitle }).first();
    await expect(projectCard).toBeVisible({ timeout: 30_000 });
    await projectCard.click();

    // The estimate figure is labelled "Estimated", never "Actual".
    const estimatedPill = adminPage.locator('[data-testid="milestone-estimated"]').first();
    await expect(estimatedPill).toBeVisible({ timeout: 30_000 });
    await expect(estimatedPill).toContainText('Estimated:');

    // The Actual pill reads the evidence-sourced aggregate.
    const actualPill = adminPage.locator('[data-testid="milestone-actual"]').first();
    await expect(actualPill).toBeVisible({ timeout: 30_000 });
    await expect(actualPill).toContainText('Actual:');

    // Compute the expected NZD strings in the page's own Intl engine (matching
    // the component). The actual (420) and the estimate (300) format to distinct
    // strings, so the actual pill showing 420 — not 300 — proves it reflects the
    // submitted evidence rather than the estimate sum.
    const { estimate, actual } = await adminPage.evaluate(
      ({ est, act }) => {
        const fmt = (n: number) =>
          new Intl.NumberFormat(undefined, {
            style: 'currency',
            currency: 'NZD',
            maximumFractionDigits: 0,
          }).format(n);
        return { estimate: fmt(est), actual: fmt(act) };
      },
      { est: ESTIMATE, act: ACTUAL },
    );
    expect(estimate).not.toBe(actual); // guard: the two amounts render differently

    await expect(estimatedPill).toContainText(estimate);
    await expect(actualPill).toContainText(actual);
    await expect(actualPill).not.toContainText(estimate);

    await snap(adminPage, 'milestone-estimated-vs-actual');
  });
});
