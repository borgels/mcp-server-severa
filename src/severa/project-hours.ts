import { z } from 'zod/v4';
import type { SeveraClient } from './client.js';
import { guidParam } from './requests.js';

/**
 * severa_project_hours_summary: one project's registered hours against its estimate, in a fixed answer form
 * (outputSchema). Conventions, as in mcp-server-template (src/example/invoices.ts):
 *
 * - Hours as decimal hours (numbers, rounded to two decimals); a field that holds hours ends in `Hours`/`hours`.
 * - Dates as ISO 8601 dates (YYYY-MM-DD).
 * - A value Severa did not give is `null`, never left out.
 * - Ids as strings.
 * - Totals cover every work hour the lookup read, not only the rows shown; `complete` is false when the page limit
 *   was reached, so the totals may be short.
 *
 * Nothing is kept between calls: every call reads Severa again.
 */

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Work hours per page (Severa's maximum) and the most pages one call reads. */
export const WORK_HOUR_PAGE_SIZE = 100;
export const MAX_WORK_HOUR_PAGES = 50;
/** The most phase rows an answer lists; `rowCount` still counts them all. */
export const MAX_PHASE_ROWS = 100;

const hours = () => z.number().finite();
const date = () => z.string().regex(ISO_DATE);

export const projectHoursRowShape = {
  phaseGuid: z.string().describe('Severa GUID of the phase.'),
  name: z.string().describe('Name of the phase as in Severa.'),
  isCompleted: z.boolean().nullable().describe('Whether the phase is marked completed.'),
  deadline: date().nullable().describe('Deadline of the phase, YYYY-MM-DD.'),
  hours: hours().describe('Hours registered directly on this phase in the period, decimal hours.'),
  billableHours: hours().describe('Of those, billable hours.'),
  estimateHours: hours().nullable().describe('Work hours estimate of the phase as Severa gives it; null when none.'),
  estimateShare: z
    .number()
    .finite()
    .nullable()
    .describe('hours / estimateHours (above 1 when over the estimate, below 0 when corrections leave net negative hours); null without a positive estimate.'),
};

export const projectHoursOutputShape = {
  project: z
    .strictObject({
      guid: z.string().describe('Severa GUID of the project.'),
      name: z.string().nullable().describe('Project name.'),
      number: z.string().nullable().describe('Project number, as text.'),
      customerName: z.string().nullable().describe('Customer name.'),
      isClosed: z.boolean().nullable().describe('Whether the project is closed.'),
      startDate: date().nullable().describe('Start date, YYYY-MM-DD.'),
      deadline: date().nullable().describe('Deadline, YYYY-MM-DD.'),
    })
    .describe('The project.'),
  period: z
    .strictObject({
      from: date().nullable().describe('First day included, YYYY-MM-DD; null for no lower limit.'),
      to: date().nullable().describe('Last day included, YYYY-MM-DD; null for no upper limit.'),
    })
    .describe('The days the hours cover (event dates).'),
  complete: z
    .boolean()
    .describe('False when the page limit was reached before every work hour was read: the totals may then be short.'),
  totals: z
    .strictObject({
      hours: hours().describe('All hours registered in the period, decimal hours.'),
      billableHours: hours().describe('Billable hours (billable status Billable).'),
      nonBillableHours: hours().describe('Hours that are not billable.'),
      invoicedHours: hours().describe('Hours already on an invoice.'),
      uninvoicedBillableHours: hours().describe('Billable hours not yet on an invoice.'),
      estimateHours: hours()
        .nullable()
        .describe('Work hours estimate of the whole project, summed over the phases; null when no phase has one.'),
      remainingHours: hours()
        .nullable()
        .describe('estimateHours - hours (negative when over the estimate); null without an estimate.'),
      estimateShare: z
        .number()
        .finite()
        .nullable()
        .describe('hours / estimateHours (above 1 when over the estimate, below 0 when corrections leave net negative hours); null without a positive estimate.'),
      entryCount: z.number().int().min(0).describe('Number of work hour entries read.'),
      peopleCount: z.number().int().min(0).describe('Number of different people who registered hours.'),
      lastEventDate: date().nullable().describe('Latest event date among the hours read, YYYY-MM-DD; null when none.'),
    })
    .describe('Totals over every work hour read, not only the rows listed.'),
  rowCount: z.number().int().min(0).describe('Number of phase rows in total (rows lists at most 100).'),
  rows: z
    .array(z.strictObject(projectHoursRowShape))
    .max(MAX_PHASE_ROWS)
    .describe('Phases with hours or an estimate, most hours first.'),
};

export const projectHoursOutputSchema = z.strictObject(projectHoursOutputShape);
export type ProjectHoursSummary = z.infer<typeof projectHoursOutputSchema>;

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : undefined;
}

function text(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** The date part of an ISO 8601 date or timestamp; null for anything else. */
function isoDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return /^(\d{4}-\d{2}-\d{2})(?:$|T)/.exec(value.trim())?.[1] ?? null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Hours rounded to two decimals, without a negative zero. */
function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

function share(used: number, estimate: number | null): number | null {
  return estimate !== null && estimate > 0 ? Math.round((used / estimate) * 10_000) / 10_000 : null;
}

/** The day after a YYYY-MM-DD date, as YYYY-MM-DD. */
function nextDay(day: string): string {
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString().slice(0, 10);
}

interface PhaseInfo {
  guid: string;
  name: string;
  parentGuid: string | null;
  isCompleted: boolean | null;
  deadline: string | null;
  estimate: number | null;
}

interface Tally {
  hours: number;
  billable: number;
}

/**
 * The project's estimate from its phases: each phase counts as the larger of its own estimate and the sum of its
 * subphases, so an estimate that Severa rolls up into a parent is not counted twice, and one set only on the parent is
 * still counted. Null when no phase has an estimate.
 */
export function projectEstimate(phases: readonly PhaseInfo[]): number | null {
  const children = new Map<string, PhaseInfo[]>();
  const known = new Set(phases.map(phase => phase.guid));
  for (const phase of phases) {
    if (phase.parentGuid && known.has(phase.parentGuid) && phase.parentGuid !== phase.guid) {
      const list = children.get(phase.parentGuid) ?? [];
      list.push(phase);
      children.set(phase.parentGuid, list);
    }
  }
  let any = false;
  const visiting = new Set<string>();
  const subtree = (phase: PhaseInfo): number => {
    if (visiting.has(phase.guid)) return 0;
    visiting.add(phase.guid);
    const own = phase.estimate;
    if (own !== null) any = true;
    const below = (children.get(phase.guid) ?? []).reduce((sum, child) => sum + subtree(child), 0);
    visiting.delete(phase.guid);
    return Math.max(own ?? 0, below);
  };
  const roots = phases.filter(phase => !phase.parentGuid || !known.has(phase.parentGuid) || phase.parentGuid === phase.guid);
  const total = roots.reduce((sum, phase) => sum + subtree(phase), 0);
  return any ? round2(total) : null;
}

function phaseInfo(value: unknown): PhaseInfo | undefined {
  const phase = record(value);
  const guid = text(phase?.guid);
  if (!phase || !guid) return undefined;
  const estimate = finiteNumber(phase.workHoursEstimate);
  return {
    guid,
    name: text(phase.name) ?? guid,
    parentGuid: text(record(phase.parentPhase)?.guid),
    isCompleted: bool(phase.isCompleted),
    deadline: isoDate(phase.deadline),
    estimate: estimate !== null && estimate >= 0 ? estimate : null,
  };
}

function isBillable(entry: JsonRecord): boolean {
  if (typeof entry.billableStatus === 'string') return entry.billableStatus === 'Billable';
  return entry.isBillable === true;
}

export interface ProjectHoursInput {
  projectGuid: string;
  eventDateStart?: string;
  eventDateEnd?: string;
}

/** Reads the project, its phases and its work hours (page by page, up to the limit) and sums them up. */
export async function projectHoursSummary(client: SeveraClient, input: ProjectHoursInput): Promise<ProjectHoursSummary> {
  const projectPath = `/v1/projects/${guidParam(input.projectGuid)}`;
  const from = input.eventDateStart ?? null;
  const to = input.eventDateEnd ?? null;

  const [projectResponse, phasesResponse] = await Promise.all([
    client.get(projectPath),
    client.get(`${projectPath}/phaseswithhierarchy`),
  ]);
  const project = record(projectResponse.data) ?? {};
  const phases = (Array.isArray(phasesResponse.data) ? phasesResponse.data : [])
    .map(phaseInfo)
    .filter((phase): phase is PhaseInfo => phase !== undefined);

  // Severa's endDate is a date-time; the day after is asked for, and the event dates are checked here, so the last day
  // is included whichever way Severa reads it.
  const query: Record<string, string | number> = { rowCount: WORK_HOUR_PAGE_SIZE };
  if (from) query.startDate = from;
  if (to) query.endDate = nextDay(to);

  const tallies = new Map<string, Tally>();
  const people = new Set<string>();
  const totals = { hours: 0, billable: 0, invoiced: 0, uninvoicedBillable: 0, entries: 0 };
  let lastDay: string | null = null;
  let complete = false;
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_WORK_HOUR_PAGES; page += 1) {
    const response = await client.get(`${projectPath}/workhours`, pageToken ? { ...query, pageToken } : query);
    for (const item of Array.isArray(response.data) ? response.data : []) {
      const entry = record(item);
      if (!entry) continue;
      const day = isoDate(entry.eventDate);
      if ((from && (!day || day < from)) || (to && (!day || day > to))) continue;
      const quantity = finiteNumber(entry.quantity) ?? 0;
      const billable = isBillable(entry);
      totals.entries += 1;
      totals.hours += quantity;
      if (billable) totals.billable += quantity;
      const invoiced = Boolean(text(record(entry.invoice)?.guid));
      if (invoiced) totals.invoiced += quantity;
      else if (billable) totals.uninvoicedBillable += quantity;
      if (day && (lastDay === null || day > lastDay)) lastDay = day;
      const user = text(record(entry.user)?.guid);
      if (user) people.add(user);
      const phaseGuid = text(record(entry.phase)?.guid);
      if (phaseGuid) {
        const tally = tallies.get(phaseGuid) ?? { hours: 0, billable: 0 };
        tally.hours += quantity;
        if (billable) tally.billable += quantity;
        tallies.set(phaseGuid, tally);
      }
    }
    pageToken = response.nextPageToken;
    if (!pageToken) {
      complete = true;
      break;
    }
  }

  const byGuid = new Map(phases.map(phase => [phase.guid, phase]));
  const rowGuids = new Set<string>([
    ...phases.filter(phase => phase.estimate !== null && phase.estimate > 0).map(phase => phase.guid),
    ...[...tallies.entries()].filter(([, tally]) => tally.hours !== 0).map(([guid]) => guid),
  ]);
  const rows = [...rowGuids]
    .map(guid => {
      const phase = byGuid.get(guid);
      const tally = tallies.get(guid) ?? { hours: 0, billable: 0 };
      const estimate = phase?.estimate ?? null;
      return {
        phaseGuid: guid,
        name: phase?.name ?? guid,
        isCompleted: phase?.isCompleted ?? null,
        deadline: phase?.deadline ?? null,
        hours: round2(tally.hours),
        billableHours: round2(tally.billable),
        estimateHours: estimate === null ? null : round2(estimate),
        estimateShare: share(tally.hours, estimate),
      };
    })
    .sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name) || a.phaseGuid.localeCompare(b.phaseGuid));

  const estimate = projectEstimate(phases);
  const allHours = round2(totals.hours);
  return {
    project: {
      guid: text(project.guid) ?? input.projectGuid,
      name: text(project.name),
      number: text(project.number),
      customerName: text(record(project.customer)?.name),
      isClosed: bool(project.isClosed),
      startDate: isoDate(project.startDate),
      deadline: isoDate(project.deadline),
    },
    period: { from, to },
    complete,
    totals: {
      hours: allHours,
      billableHours: round2(totals.billable),
      nonBillableHours: round2(totals.hours - totals.billable),
      invoicedHours: round2(totals.invoiced),
      uninvoicedBillableHours: round2(totals.uninvoicedBillable),
      estimateHours: estimate,
      remainingHours: estimate === null ? null : round2(estimate - totals.hours),
      estimateShare: share(totals.hours, estimate),
      entryCount: totals.entries,
      peopleCount: people.size,
      lastEventDate: lastDay,
    },
    rowCount: rows.length,
    rows: rows.slice(0, MAX_PHASE_ROWS),
  };
}
