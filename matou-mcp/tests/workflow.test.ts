import { describe, it, expect, vi } from "vitest";
import { submitForReview, saveEvidenceDraft, editContribution, acceptOffer, registerWorkflowTools } from "../src/tools/workflow.js";
import { MatouClient, MatouApiError } from "../src/backend.js";
import { MemberDirectory } from "../src/members.js";

function ctxSeq(responses: { ok: boolean; status: number; body: string }[]) {
  const calls: any[] = [];
  let i = 0;
  const fetchFn = vi.fn(async (url: string, init: any) => {
    calls.push({ url, init });
    const r = responses[i++];
    return { ok: r.ok, status: r.status, text: async () => r.body };
  });
  const ctx = {
    client: new MatouClient("http://x", "EBEN", fetchFn as any),
    config: { baseUrl: "http://x", actingAid: "EBEN", env: "test" as const, readonly: false },
    members: new MemberDirectory([]),
  };
  return { ctx, calls };
}

describe("submitForReview fractional-hours fallback", () => {
  it("retries with rounded hours and a derivation note when the backend rejects a fraction", async () => {
    const { ctx, calls } = ctxSeq([
      { ok: false, status: 400, body: '{"error":"invalid request body"}' },
      { ok: true, status: 200, body: '{"status":"needs_review","actual_duration":24}' },
    ]);
    const result = (await submitForReview(ctx, {
      contribution_id: "ctr_1",
      completion_notes: "done",
      actual_hours: 24.375,
      actual_amount: 1950,
    })) as Record<string, unknown>;
    const retryBody = JSON.parse(calls[1].init.body);
    expect(retryBody.actual_duration).toBe(24);
    expect(retryBody.actual_cost).toBe(1950);
    expect(retryBody.completion_notes).toMatch(/24.375 hrs @ \$80.00\/hr = \$1950/);
    expect(result._note).toMatch(/fractional hours/);
  });

  it("does not retry for an integer hours value", async () => {
    const { ctx, calls } = ctxSeq([{ ok: false, status: 400, body: '{"error":"invalid request body"}' }]);
    await expect(
      submitForReview(ctx, { contribution_id: "ctr_1", completion_notes: "x", actual_hours: 24 }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });
});

describe("saveEvidenceDraft", () => {
  it("POSTs the evidence to the save-evidence-draft endpoint with rbac", async () => {
    const { ctx, calls } = ctxSeq([
      { ok: true, status: 200, body: '{"id":"ctr_1","status":"assigned"}' },
    ]);
    const result = (await saveEvidenceDraft(ctx, {
      contribution_id: "ctr_1",
      completion_notes: "partial work so far",
      evidence_urls: ["https://gitlab/mr/1"],
      acceptance_notes: ["criterion met"],
      actual_amount: 100,
      actual_hours: 2,
    })) as Record<string, unknown>;
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://x/api/v1/contributions/ctr_1/save-evidence-draft");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers["X-User-AID"]).toBe("EBEN");
    const body = JSON.parse(calls[0].init.body);
    expect(body).toEqual({
      completion_notes: "partial work so far",
      evidence_urls: ["https://gitlab/mr/1"],
      acceptance_notes: ["criterion met"],
      actual_cost: 100,
      actual_duration: 2,
    });
    // Draft must not move the contribution into review.
    expect(result.status).toBe("assigned");
  });

  it("retries with rounded hours and a derivation note when the backend rejects a fraction", async () => {
    const { ctx, calls } = ctxSeq([
      { ok: false, status: 400, body: '{"error":"invalid request body"}' },
      { ok: true, status: 200, body: '{"status":"assigned","actual_duration":24}' },
    ]);
    const result = (await saveEvidenceDraft(ctx, {
      contribution_id: "ctr_1",
      completion_notes: "done",
      actual_hours: 24.375,
      actual_amount: 1950,
    })) as Record<string, unknown>;
    expect(calls[0].url).toBe("http://x/api/v1/contributions/ctr_1/save-evidence-draft");
    const retryBody = JSON.parse(calls[1].init.body);
    expect(retryBody.actual_duration).toBe(24);
    expect(retryBody.actual_cost).toBe(1950);
    expect(retryBody.completion_notes).toMatch(/24.375 hrs @ \$80.00\/hr = \$1950/);
    expect(result._note).toMatch(/fractional hours/);
  });
});

describe("acceptOffer", () => {
  it("POSTs an empty body to the accept-offer endpoint with the acting-identity header", async () => {
    const { ctx, calls } = ctxSeq([
      { ok: true, status: 200, body: '{"id":"ctr_1","status":"assigned","assigned_contributor_id":"EBEN"}' },
    ]);
    const result = (await acceptOffer(ctx, { contribution_id: "ctr_1" })) as Record<string, unknown>;
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://x/api/v1/contributions/ctr_1/accept-offer");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers["X-User-AID"]).toBe("EBEN");
    expect(JSON.parse(calls[0].init.body)).toEqual({});
    expect(result.status).toBe("assigned");
    expect(result.assigned_contributor_id).toBe("EBEN");
  });

  it("surfaces a wrong-recipient error from the backend", async () => {
    const { ctx } = ctxSeq([
      { ok: false, status: 400, body: '{"error":"contribution is offered to X, not Y"}' },
    ]);
    await expect(acceptOffer(ctx, { contribution_id: "ctr_1" })).rejects.toThrow(/offered to X, not Y/);
  });
});

function editCtx(members: { aid: string; name: string }[] = []) {
  return (responses: { ok: boolean; status: number; body: string }[]) => {
    const calls: any[] = [];
    let i = 0;
    const fetchFn = vi.fn(async (url: string, init: any) => {
      calls.push({ url, init });
      const r = responses[i++];
      return { ok: r.ok, status: r.status, text: async () => r.body };
    });
    const ctx = {
      client: new MatouClient("http://x", "EBEN", fetchFn as any),
      config: { baseUrl: "http://x", actingAid: "EBEN", env: "test" as const, readonly: false },
      members: new MemberDirectory(members),
    };
    return { ctx, calls };
  };
}

describe("editContribution", () => {
  it("PUTs only the supplied fields with rbac and resolves assignee names", async () => {
    const { ctx, calls } = editCtx([{ aid: "EABC", name: "Hemi" }])([
      { ok: true, status: 200, body: '{"id":"ctr_1","title":"New title"}' },
    ]);
    const result = (await editContribution(ctx, {
      contribution_id: "ctr_1",
      title: "New title",
      deadline: "2026-12-01",
      assignee: "Hemi",
    })) as Record<string, unknown>;
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://x/api/v1/contributions/ctr_1");
    expect(calls[0].init.method).toBe("PUT");
    expect(calls[0].init.headers["X-User-AID"]).toBe("EBEN");
    const body = JSON.parse(calls[0].init.body);
    expect(body).toEqual({ title: "New title", deadline: "2026-12-01", assigned_contributor_id: "EABC" });
    expect(body.contribution_type).toBeUndefined();
    expect(body.description).toBeUndefined();
    expect(result.id).toBe("ctr_1");
  });

  it("maps estimated_hours to estimated_duration", async () => {
    const { ctx, calls } = editCtx()([{ ok: true, status: 200, body: "{}" }]);
    await editContribution(ctx, { contribution_id: "ctr_1", estimated_hours: 12 });
    expect(JSON.parse(calls[0].init.body)).toEqual({ estimated_duration: 12 });
  });

  it("throws without hitting the backend when no editable field is supplied", async () => {
    const { ctx, calls } = editCtx()([]);
    await expect(editContribution(ctx, { contribution_id: "ctr_1" })).rejects.toThrow(/at least one field/i);
    expect(calls).toHaveLength(0);
  });

  it("surfaces a backend permission-denied response as an error", async () => {
    const { ctx } = editCtx()([{ ok: false, status: 403, body: '{"error":"permission denied"}' }]);
    await expect(
      editContribution(ctx, { contribution_id: "ctr_1", title: "x" }),
    ).rejects.toBeInstanceOf(MatouApiError);
  });

  it("surfaces a not-found response as an error", async () => {
    const { ctx } = editCtx()([{ ok: false, status: 404, body: '{"error":"contribution not found"}' }]);
    await expect(
      editContribution(ctx, { contribution_id: "missing", title: "x" }),
    ).rejects.toThrow();
  });
});

describe("edit_contribution registration", () => {
  function fakeServer() {
    const tools: string[] = [];
    const server = { tool: vi.fn((name: string) => { tools.push(name); }) };
    return { server, tools };
  }
  function regCtx(readonly: boolean) {
    return {
      client: new MatouClient("http://x", "EBEN", (async () => ({ ok: true, status: 200, text: async () => "{}" })) as any),
      config: { baseUrl: "http://x", actingAid: "EBEN", env: "test" as const, readonly },
      members: new MemberDirectory([]),
    };
  }
  it("exposes edit_contribution as a mutating tool", () => {
    const { server, tools } = fakeServer();
    registerWorkflowTools(server as any, regCtx(false) as any);
    expect(tools).toContain("edit_contribution");
  });
  it("hides edit_contribution when readonly", () => {
    const { server, tools } = fakeServer();
    registerWorkflowTools(server as any, regCtx(true) as any);
    expect(tools).not.toContain("edit_contribution");
  });
  it("exposes save_evidence_draft as a mutating tool", () => {
    const { server, tools } = fakeServer();
    registerWorkflowTools(server as any, regCtx(false) as any);
    expect(tools).toContain("save_evidence_draft");
  });
  it("hides save_evidence_draft when readonly", () => {
    const { server, tools } = fakeServer();
    registerWorkflowTools(server as any, regCtx(true) as any);
    expect(tools).not.toContain("save_evidence_draft");
  });
  it("exposes accept_offer as a mutating tool", () => {
    const { server, tools } = fakeServer();
    registerWorkflowTools(server as any, regCtx(false) as any);
    expect(tools).toContain("accept_offer");
  });
  it("hides accept_offer when readonly", () => {
    const { server, tools } = fakeServer();
    registerWorkflowTools(server as any, regCtx(true) as any);
    expect(tools).not.toContain("accept_offer");
  });
});
