import { afterEach, describe, expect, it, vi } from "vitest";
import { requestJson } from "../src/http.js";
import { clearSecret, registerSecret } from "../src/log.js";
import { LinearTracker } from "../src/tracker/linear.js";

function dropped(): Response {
  return { ok: true, status: 200, text: async () => Promise.reject(new TypeError("terminated")) } as unknown as Response;
}

function answers(body: object): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

afterEach(() => vi.unstubAllGlobals());

describe("a connection that drops while the answer is read", () => {
  it("is tried again for a read", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(dropped()).mockResolvedValueOnce(answers({ ok: 1 }));
    vi.stubGlobal("fetch", fetch);
    expect(await requestJson("https://example.com", {}, "GitHub")).toEqual({ ok: 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("is not tried again for a write", async () => {
    const fetch = vi.fn().mockResolvedValue(dropped());
    vi.stubGlobal("fetch", fetch);
    await expect(requestJson("https://example.com", { method: "POST" }, "GitHub")).rejects.toThrow(/connection dropped/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("never posts a Linear comment twice, and says to look first", async () => {
    const fetch = vi.fn().mockResolvedValue(dropped());
    vi.stubGlobal("fetch", fetch);
    await expect(new LinearTracker("key").comment("id-1", "Hello")).rejects.toThrow(/did not confirm the change/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("Linear comments", () => {
  it("marks a comment without a workspace member as coming from outside", async () => {
    const nodes = [
      { id: "c1", body: "From a member", createdAt: "2026-01-01T00:00:00.000Z", user: { name: "Alex" } },
      { id: "c2", body: "From a synced thread", createdAt: "2026-01-02T00:00:00.000Z", user: null },
    ];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(answers({ data: { issue: { comments: { nodes } } } })));
    const comments = await new LinearTracker("key").comments("id-1");
    expect(comments.map((c) => [c.author, c.outsider])).toEqual([["Alex", false], [null, true]]);
  });

  it("never sends a saved key in a comment", async () => {
    const key = ["made", "up", "linear", "value"].join("-");
    const fetch = vi.fn().mockResolvedValue(answers({ data: { commentCreate: { comment: { id: "c1", body: "", createdAt: "2026-01-01T00:00:00.000Z" } } } }));
    vi.stubGlobal("fetch", fetch);
    registerSecret("MADE_UP_KEY", key);
    await new LinearTracker("key").comment("id-1", `The value is ${key}`);
    clearSecret("MADE_UP_KEY");
    expect(String(fetch.mock.calls[0]?.[1]?.body)).toContain("The value is");
    expect(String(fetch.mock.calls[0]?.[1]?.body)).not.toContain(key);
  });
});
