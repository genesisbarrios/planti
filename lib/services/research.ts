import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { TrendSummary } from "@/lib/analysis/analyze";
import { isConfigured, tavilyEnv } from "@/lib/env";
import { decideResearch, type PriorResearchRun } from "@/lib/research/policy";
import { searchTavily } from "@/lib/research/tavily";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Plant } from "@/lib/types/domain";

/** Sources below this Tavily relevance score are not treated as evidence. */
const MIN_RELEVANCE = 0.3;
const MAX_SOURCES = 4;

export type ResearchSourceEvidence = { id: string; title: string; url: string; domain: string | null; excerpt: string };

export type ResearchEvidence = {
  runId: string;
  question: string;
  reason: string;
  status: "completed" | "no_reliable_sources";
  reused: boolean;
  researchedAt: string;
  summary: string | null;
  sources: ResearchSourceEvidence[];
};

type RunRow = { id: string; query: string; status: string; reason: string | null; result_summary: string | null; created_at: string };
type SourceRow = { id: string; title: string; url: string; domain: string | null; excerpt: string | null };

async function loadSources(client: SupabaseClient, runId: string): Promise<ResearchSourceEvidence[]> {
  const { data, error } = await client
    .from("research_sources")
    .select("id, title, url, domain, excerpt")
    .eq("research_run_id", runId)
    .order("relevance_score", { ascending: false, nullsFirst: false })
    .limit(MAX_SOURCES);
  if (error || !data) return [];
  return (data as SourceRow[]).map((s) => ({ ...s, excerpt: s.excerpt ?? "" }));
}

/**
 * Selective external research for one assessment. The deterministic policy
 * decides whether the plant's data raises a question worth researching; stored
 * research is reused, and Tavily is called only for a new question. Returns
 * null when no research applies. Never throws: research is supporting
 * evidence, and the assessment proceeds without it.
 *
 * The caller must already have verified that the user owns the plant.
 */
export async function gatherResearch(
  userClient: SupabaseClient,
  plant: Plant,
  analysis: TrendSummary,
  now: Date,
): Promise<ResearchEvidence | null> {
  if (!isConfigured("tavily") || !isConfigured("supabaseAdmin")) return null;
  try {
    const { data: runs } = await userClient
      .from("research_runs")
      .select("id, query, status, reason, result_summary, created_at")
      .eq("plant_id", plant.id)
      .order("created_at", { ascending: false })
      .limit(20);
    const priorRows = (runs ?? []) as RunRow[];
    const priorRuns: PriorResearchRun[] = priorRows.map((r) => ({ id: r.id, query: r.query, status: r.status, createdAt: r.created_at }));

    const decision = decideResearch({ species: plant.species, analysis, priorRuns, now });
    if (decision.kind === "skip") return null;

    if (decision.kind === "reuse") {
      const row = priorRows.find((r) => r.id === decision.run.id)!;
      return {
        runId: row.id,
        question: row.query,
        reason: decision.reason,
        status: row.status === "completed" ? "completed" : "no_reliable_sources",
        reused: true,
        researchedAt: row.created_at,
        summary: row.result_summary,
        sources: await loadSources(userClient, row.id),
      };
    }

    const env = tavilyEnv();
    const result = await searchTavily({ apiKey: env.apiKey, baseUrl: env.baseUrl, query: decision.query });
    const admin = createAdminClient();
    const { data: claims } = await userClient.auth.getClaims();
    const userId = typeof claims?.claims?.sub === "string" ? claims.claims.sub : null;

    if (!result.ok) {
      console.error("gatherResearch: Tavily call failed", result.error, result.status ?? "");
      await admin.from("research_runs").insert({
        plant_id: plant.id,
        user_id: userId,
        query: decision.query,
        research_mode: "search",
        status: "failed",
        reason: decision.reason,
        provider_metadata: { provider: "tavily", error: result.error, status: result.status ?? null, latency_ms: result.latencyMs },
      });
      return null;
    }

    const kept = result.sources
      .filter((s) => s.excerpt && (s.score === null || s.score >= MIN_RELEVANCE))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, MAX_SOURCES);
    const status = kept.length ? "completed" : "no_reliable_sources";
    const summary = kept.length ? result.answer : null;

    const { data: run, error: runError } = await admin
      .from("research_runs")
      .insert({
        plant_id: plant.id,
        user_id: userId,
        query: decision.query,
        research_mode: "search",
        status,
        reason: decision.reason,
        result_summary: summary,
        provider_metadata: {
          provider: "tavily",
          topic: decision.topic,
          request_id: result.requestId,
          latency_ms: result.latencyMs,
          results_returned: result.sources.length,
        },
      })
      .select("id, created_at")
      .single();
    if (runError || !run) {
      console.error("gatherResearch: persist run failed", runError?.code);
      return null;
    }

    let sources: ResearchSourceEvidence[] = [];
    if (kept.length) {
      const { data: inserted, error: sourcesError } = await admin
        .from("research_sources")
        .insert(
          kept.map((s) => ({
            research_run_id: run.id,
            title: s.title,
            url: s.url,
            domain: s.domain,
            published_at: s.publishedAt,
            relevance_score: s.score,
            excerpt: s.excerpt,
          })),
        )
        .select("id, title, url, domain, excerpt");
      if (sourcesError) console.error("gatherResearch: persist sources failed", sourcesError.code);
      sources = ((inserted ?? []) as SourceRow[]).map((s) => ({ ...s, excerpt: s.excerpt ?? "" }));
    }

    return {
      runId: run.id,
      question: decision.query,
      reason: decision.reason,
      status: sources.length ? "completed" : "no_reliable_sources",
      reused: false,
      researchedAt: run.created_at,
      summary,
      sources,
    };
  } catch (err) {
    console.error("gatherResearch: unexpected error", err instanceof Error ? err.message : err);
    return null;
  }
}

/** Links research to the assessment that used it. Best effort. */
export async function linkResearchToAssessment(research: ResearchEvidence, assessmentId: string): Promise<void> {
  try {
    const admin = createAdminClient();
    if (!research.reused) {
      await admin.from("research_runs").update({ assessment_id: assessmentId }).eq("id", research.runId).is("assessment_id", null);
    }
    if (research.sources.length) {
      await admin.from("assessment_evidence").insert({
        assessment_id: assessmentId,
        evidence_type: "external_source",
        research_source_ids: research.sources.map((s) => s.id),
        claim: `Background guidance for: ${research.question}`.slice(0, 1000),
        evidence_summary: research.summary?.slice(0, 2000) ?? null,
      });
    }
  } catch (err) {
    console.error("linkResearchToAssessment failed", err instanceof Error ? err.message : err);
  }
}
