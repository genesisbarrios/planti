import type { TrendSummary } from "@/lib/analysis/analyze";

/**
 * Deterministic research policy. Planti searches the web only when its own
 * data raises a question it cannot answer from measurements alone, and it
 * reuses stored research instead of searching again. Readings never trigger a
 * search by themselves.
 */

export const RESEARCH_REUSE_DAYS = 30;

export type ResearchTopic = "species_care" | "no_response_to_watering" | "unexplained_drop";

export type PriorResearchRun = { id: string; query: string; status: string; createdAt: string };

export type ResearchDecision =
  | { kind: "search"; topic: ResearchTopic; query: string; reason: string }
  | { kind: "reuse"; topic: ResearchTopic; run: PriorResearchRun; reason: string }
  | { kind: "skip"; reason: string };

/** Keeps the species name usable as a search phrase and nothing more. */
export function normalizeSpecies(species: string | null | undefined): string | null {
  const raw = (species ?? "").trim();
  if (/^(unknown|n\/?a|none|\?+)$/i.test(raw)) return null;
  const cleaned = raw
    .replace(/[^\p{L}\p{N}\s'’().-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || null;
}

export const normalizeQuery = (q: string) => q.trim().toLowerCase().replace(/\s+/g, " ");

function questionFor(species: string, analysis: TrendSummary): { topic: ResearchTopic; query: string; reason: string } {
  const lastWatering = analysis.interventions.at(-1);
  if (lastWatering?.outcome === "no_measurable_change") {
    return {
      topic: "no_response_to_watering",
      query: `${species} soil moisture not increasing after watering causes`,
      reason: "The last watering produced no measurable rise in soil moisture, which the readings alone cannot explain.",
    };
  }

  const lastChange = analysis.suddenChanges.at(-1);
  const unexplainedDrop =
    lastChange?.direction === "drop" &&
    (!analysis.lastWateringAt || Date.parse(lastChange.startedAt) > Date.parse(analysis.lastWateringAt));
  if (unexplainedDrop) {
    return {
      topic: "unexplained_drop",
      query: `${species} soil drying out quickly causes`,
      reason: `Soil moisture dropped suddenly from ${lastChange.fromPercent}% to ${lastChange.toPercent}% with no logged care event to explain it.`,
    };
  }

  return {
    topic: "species_care",
    query: `${species} watering needs soil moisture`,
    reason: `Planti has no stored care guidance for ${species} yet, so it cannot compare the readings with what this species needs.`,
  };
}

export function decideResearch(input: {
  species: string | null;
  analysis: TrendSummary;
  priorRuns: PriorResearchRun[];
  now: Date;
}): ResearchDecision {
  const species = normalizeSpecies(input.species);
  if (!species) {
    return { kind: "skip", reason: "Species is unknown, so web research would only return generic advice." };
  }
  if (input.analysis.sampleCount === 0) {
    return { kind: "skip", reason: "No readings yet; research waits until there is data to compare it with." };
  }

  const question = questionFor(species, input.analysis);
  const cutoff = input.now.getTime() - RESEARCH_REUSE_DAYS * 86_400_000;
  const reusable = input.priorRuns.find(
    (r) =>
      normalizeQuery(r.query) === normalizeQuery(question.query) &&
      (r.status === "completed" || r.status === "no_reliable_sources") &&
      Date.parse(r.createdAt) >= cutoff,
  );
  if (reusable) {
    return { kind: "reuse", topic: question.topic, run: reusable, reason: question.reason };
  }
  return { kind: "search", ...question };
}
