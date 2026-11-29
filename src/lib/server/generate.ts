import "server-only";
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { StudyDraftSchema, type Study } from "@/lib/study";
import {
  checkPlanTalks,
  checkTalks,
  overusedSpeakers,
  planSpeakers,
  recentTalksNote,
  talkCorrectionNote,
  varietyNote,
  type CitedTalk,
} from "@/lib/talks";
import { PlanSchema, type PreparedPlan } from "@/lib/plans";
import { buildPlanPrompt, buildSystemPrompt, type ReaderProfile } from "@/lib/server/prompt";
import { effortFor, routeFor, type Route, type Task } from "@/lib/server/models";
import { problemsIn, repairedCopy, verseCountNote, type ReferenceProblem } from "@/lib/references";
import { notify } from "@/lib/server/notify";

/**
 * Study and plan generation: the one place Spindle calls the model, for the
 * website's routes and the iPhone's alike.
 *
 * Which model prepares each request is chosen in `lib/server/models.ts`
 * (decision 0005). Each request gets two tries: the first on the chosen model,
 * the second on the step-up model when the first failed — cut off, declined,
 * the wrong shape, or the model service itself erroring.
 *
 * Every scripture reference in what comes back is checked against the real
 * verse counts (`lib/references.ts`). A first try that cites a verse that does
 * not exist is sent up with a note of what was wrong; if the second still
 * does, those references are cut back to the chapter or book, which exist.
 *
 * Every conference talk in a study is checked against the list of real talks
 * (`lib/talks.ts`). A real one gets its true conference and its own address;
 * a first try that cites one that is not real is sent up with a note naming
 * it and listing that speaker's real talks; if the second still does, that
 * talk is left out. A talk that does not exist never reaches anyone. Plans
 * get the same check on every item that names a talk.
 *
 * Variety: a first try whose two study talks share a speaker, or whose plan
 * leans on one speaker more than three times (unless the request named
 * them), is sent up with a note asking for other voices. The website's
 * studies are also told which talks the reader's recent studies used.
 */

/** The most talks one speaker may give a plan before it is sent back. */
const PLAN_PER_SPEAKER = 3;

export type Generated<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; message: string; type: string };

const fail = (status: number, message: string, type = "error") =>
  ({ ok: false, status, message, type }) as const;

function client() {
  return new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
}

/** The model for each of the two tries. Without a step-up model, the second
 *  try is the first model again, as it always was. */
function tries(route: Route): [string, string] {
  return [route.first, route.stepUp ?? route.first];
}

/** `output_config` for one try, leaving out effort where the model refuses it. */
function outputConfig<F>(task: Task, model: string, format: F) {
  const effort = effortFor(task, model);
  return { format, ...(effort ? { effort } : {}) };
}

/**
 * Whether an error from the model service is worth trying again on the
 * step-up model: the cheaper model overloaded, rate-limited or unavailable.
 * Not a broken connection, which the next model would hit as well.
 */
function worthSteppingUp(e: unknown): boolean {
  return e instanceof Anthropic.APIError && !(e instanceof Anthropic.APIConnectionError);
}

/**
 * One line per generation in Vercel's logs: which model, and how many tokens
 * went in and out. That is what the bill is made of, so it is what a decision
 * to change models gets measured against.
 */
function logUsage(task: Task, model: string, attempt: number, response: Anthropic.Message) {
  console.info(
    JSON.stringify({
      event: "generated",
      task,
      model,
      attempt: attempt + 1,
      stop: response.stop_reason,
      input_tokens: response.usage.input_tokens,
      output_tokens: response.usage.output_tokens,
    }),
  );
}

/** What the second try is told when the first cited verses that don't exist. */
function correctionNote(problems: ReferenceProblem[]): string {
  const listed = [...new Set(problems.map((p) => p.written))].join(", ");
  return `\n\nA previous draft cited scripture references that do not exist: ${listed}. Cite only chapters and verses that exist.`;
}

/** A line in the log whenever a draft cites references that don't exist. */
function logProblems(task: Task, model: string, attempt: number, problems: ReferenceProblem[]) {
  console.warn(
    JSON.stringify({
      event: "reference_problems",
      task,
      model,
      attempt: attempt + 1,
      references: problems.map((p) => p.written),
    }),
  );
}

/** A line in the log whenever a draft cites talks that are not real. */
function logTalkProblems(model: string, attempt: number, unreal: CitedTalk[], task: Task = "study") {
  console.warn(
    JSON.stringify({
      event: "talk_problems",
      task,
      model,
      attempt: attempt + 1,
      talks: unreal.map((t) => `${t.speaker} — "${t.talk}" (${t.session})`),
    }),
  );
}

/** A line in the log whenever a draft leans on too few speakers. */
function logVariety(task: Task, model: string, attempt: number, speakers: string[]) {
  console.warn(JSON.stringify({ event: "talk_variety", task, model, attempt: attempt + 1, speakers }));
}

/** A line in the log when the first model's error sends a request up. */
function stepUpLog(model: string, e: unknown) {
  const status = e instanceof Anthropic.APIError ? e.status : undefined;
  console.warn(JSON.stringify({ event: "stepped_up", from: model, status }));
}

/** The SDK's errors, in the words the web app uses. Each one also goes to
 *  Dave's phone (decision 0006); an empty credit balance loudest of all. */
async function apiFailure(task: Task, e: unknown): Promise<Generated<never> | null> {
  if (e instanceof Anthropic.APIConnectionError) {
    await notify({ title: `Spindle couldn't reach Anthropic (${task})`, message: e.message, tags: ["warning"] });
    return fail(502, "Couldn't reach the study service — check your connection.", "network");
  }
  if (e instanceof Anthropic.RateLimitError) {
    await notify({ title: `Anthropic is rate-limiting Spindle (${task})`, message: e.message, tags: ["hourglass"] });
    return fail(429, "The study service is busy — wait a moment and tap again.", "rate_limit");
  }
  if (e instanceof Anthropic.APIError) {
    // The detail (an empty credit balance, a retired model name) is for the
    // log and for Dave, not for somebody in the middle of their scripture study.
    console.error("model call failed", e.status, e.message);
    const outOfCredit = /credit balance/i.test(e.message);
    await notify(
      outOfCredit
        ? {
            title: "Spindle is out of Anthropic credit",
            message: "Studies and plans are failing until credit is added at console.anthropic.com → Billing.",
            priority: 5,
            tags: ["rotating_light"],
          }
        : { title: `Spindle ${task} failed: Anthropic error ${e.status ?? ""}`, message: e.message, priority: 4, tags: ["warning"] },
    );
    return fail(502, "The study service is unavailable right now — please try again in a little while.", "api");
  }
  return null;
}

/** The last word when both tries failed for some other reason. */
async function gaveUp(task: Task, message: string): Promise<Generated<never>> {
  await notify({ title: `A Spindle ${task} failed`, message, tags: ["warning"] });
  return fail(502, message);
}

function text(response: Anthropic.Message): string {
  return response.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

export async function generateStudy(
  reference: string,
  volumeName: string,
  profile: ReaderProfile | null,
  passage: { book: string | null; chapters: number[] } = { book: null, chapters: [] },
  recentTalks: { speaker?: unknown; talk?: unknown }[] = [],
): Promise<Generated<Study>> {
  const anthropic = client();
  const models = tries(routeFor("study"));
  // Grounding: the model is told how long each chapter is before it writes.
  const counts = verseCountNote(passage.book, passage.chapters);
  let ask = `Prepare a complete study for: ${reference} (${volumeName}).${counts ? ` ${counts}` : ""}${recentTalksNote(recentTalks)}`;
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const model = models[attempt];
    try {
      // Streamed so a long generation keeps the connection alive.
      const stream = anthropic.messages.stream({
        model,
        max_tokens: 4096,
        system: buildSystemPrompt(profile),
        messages: [{ role: "user", content: ask }],
        output_config: outputConfig("study", model, zodOutputFormat(StudyDraftSchema)),
      });
      const response = await stream.finalMessage();
      logUsage("study", model, attempt, response);
      if (response.stop_reason === "max_tokens") {
        lastError = "The study was cut off — try fewer chapters, or tap again.";
        continue;
      }
      if (response.stop_reason === "refusal") {
        lastError = "That passage couldn't be prepared right now — please tap again.";
        continue;
      }
      let candidate: unknown;
      try {
        candidate = JSON.parse(text(response));
      } catch {
        lastError = "The study came back incomplete — try fewer chapters, or tap again.";
        continue;
      }
      const validated = StudyDraftSchema.safeParse(candidate);
      if (validated.success) {
        const problems = problemsIn(validated.data);
        const { real, unreal } = checkTalks(validated.data.conference);
        if (problems.length > 0) logProblems("study", model, attempt, problems);
        if (unreal.length > 0) logTalkProblems(model, attempt, unreal);
        const overused = overusedSpeakers(real.map((t) => t.speaker), 1);
        if (overused.length > 0) logVariety("study", model, attempt, overused);
        if (attempt === 0 && (problems.length > 0 || unreal.length > 0 || overused.length > 0)) {
          if (problems.length > 0) ask += correctionNote(problems);
          if (unreal.length > 0) ask += talkCorrectionNote(unreal);
          if (overused.length > 0) ask += varietyNote(overused, 1);
          continue;
        }
        // Real talks only, each with its own address; references that still
        // do not exist cut back to ones that do.
        const study: Study = { ...validated.data, conference: real };
        return { ok: true, value: problems.length > 0 ? repairedCopy(study) : study };
      }
      lastError = "The study came back in an unexpected shape.";
    } catch (e) {
      if (attempt === 0 && models[1] !== model && worthSteppingUp(e)) {
        stepUpLog(model, e);
        continue;
      }
      const failure = await apiFailure("study", e);
      if (failure) return failure;
      lastError = e instanceof Error ? e.message : "Unknown error.";
    }
  }
  return gaveUp("study", lastError || "The study service returned an empty response — tap again.");
}

export async function generatePlan(
  request: string,
  profile: ReaderProfile | null,
): Promise<Generated<PreparedPlan>> {
  const anthropic = client();
  const models = tries(routeFor("plan", request));
  let ask = `Create a study plan for this request: ${request}`;
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const model = models[attempt];
    try {
      const stream = anthropic.messages.stream({
        model,
        max_tokens: 8192,
        system: buildPlanPrompt(profile),
        messages: [{ role: "user", content: ask }],
        output_config: outputConfig("plan", model, zodOutputFormat(PlanSchema)),
      });
      const response = await stream.finalMessage();
      logUsage("plan", model, attempt, response);
      if (response.stop_reason === "max_tokens") {
        lastError = "The plan came out too long — try describing a narrower topic.";
        continue;
      }
      if (response.stop_reason === "refusal") {
        lastError = "That request couldn't be turned into a study plan — try rephrasing it around a gospel topic.";
        continue;
      }
      let candidate: unknown;
      try {
        candidate = JSON.parse(text(response));
      } catch {
        lastError = "The plan came back incomplete — tap again, or try a narrower topic.";
        continue;
      }
      const validated = PlanSchema.safeParse(candidate);
      if (validated.success && validated.data.items.length > 0) {
        const problems = problemsIn(validated.data);
        const talks = checkPlanTalks(validated.data.items);
        if (problems.length > 0) logProblems("plan", model, attempt, problems);
        if (talks.unreal.length > 0) logTalkProblems(model, attempt, talks.unreal, "plan");
        const overused = overusedSpeakers(planSpeakers(talks.items), PLAN_PER_SPEAKER, request);
        if (overused.length > 0) logVariety("plan", model, attempt, overused);
        if (attempt === 0 && (problems.length > 0 || talks.unreal.length > 0 || overused.length > 0)) {
          if (problems.length > 0) ask += correctionNote(problems);
          if (talks.unreal.length > 0) ask += talkCorrectionNote(talks.unreal);
          if (overused.length > 0) ask += varietyNote(overused, PLAN_PER_SPEAKER);
          continue;
        }
        if (talks.items.length === 0) {
          lastError = "That plan couldn't be built from real talks — try a broader topic, or tap again.";
          continue;
        }
        // Real talks only; the web route caps what it saves at 60 items and
        // these lengths; the phone saves what it is sent, so the cap moves here.
        const checkedPlan = { ...validated.data, items: talks.items };
        const plan = problems.length > 0 ? repairedCopy(checkedPlan) : checkedPlan;
        return {
          ok: true,
          value: {
            title: plan.title.slice(0, 200),
            description: plan.description.slice(0, 1000),
            items: plan.items.slice(0, 60).map((item) => ({
              title: item.title.slice(0, 300),
              subtitle: item.subtitle.slice(0, 500),
              reference: item.reference.slice(0, 300),
              ...(item.url ? { url: item.url } : {}),
            })),
          },
        };
      }
      lastError = "The plan came back in an unexpected shape — tap again.";
    } catch (e) {
      if (attempt === 0 && models[1] !== model && worthSteppingUp(e)) {
        stepUpLog(model, e);
        continue;
      }
      const failure = await apiFailure("plan", e);
      if (failure) return failure;
      lastError = e instanceof Error ? e.message : "Unknown error.";
    }
  }
  return gaveUp("plan", lastError || "Couldn't create that plan — tap again.");
}
