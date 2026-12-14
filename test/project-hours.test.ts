// severa_project_hours_summary: totals over every work hour read, the estimate from the phases, rows most hours first,
// the period, `complete`, and the fixed answer form in the MCP server and the gateway. Made-up data only.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v4';
import { createSeveraGateway, SEVERA_READ_SCOPE, severaToolCatalog } from '../src/gateway.js';
import { SeveraClient } from '../src/severa/client.js';
import {
  MAX_WORK_HOUR_PAGES,
  projectEstimate,
  projectHoursOutputSchema,
  projectHoursSummary,
} from '../src/severa/project-hours.js';
import { fixedFormResult, OUTPUT_NOT_IN_FORM_NOTE, registerSeveraTools } from '../src/tools/severa.js';

const ID = 'qqqqwwwwzzzzxxxx1';
const SECRET = 'jjjjkkkkvvvvyyyy2';
const ISSUED = 'ttttuuuuffffhhhh5';
const BASE = 'https://severa.example.test/rest-api';
const PROJECT = '11111111-2222-4333-8444-555555555555';
const ROOT = 'aaaaaaaa-0000-4000-8000-000000000001';
const DESIGN = 'aaaaaaaa-0000-4000-8000-000000000002';
const BUILD = 'aaaaaaaa-0000-4000-8000-000000000003';
const BUILD_FRONT = 'aaaaaaaa-0000-4000-8000-000000000004';
const BUILD_BACK = 'aaaaaaaa-0000-4000-8000-000000000005';
const USER_1 = 'bbbbbbbb-0000-4000-8000-000000000001';
const USER_2 = 'bbbbbbbb-0000-4000-8000-000000000002';
const INVOICE = 'cccccccc-0000-4000-8000-000000000001';

const project = {
  guid: PROJECT,
  name: 'Harbour Website',
  number: 1042,
  customer: { guid: 'dddddddd-0000-4000-8000-000000000001', name: 'Nordlys Rådgivning ApS' },
  isClosed: false,
  startDate: '2026-09-01',
  deadline: '2027-01-31T00:00:00',
};

const phases = [
  { guid: ROOT, name: 'Harbour Website', parentPhase: null, workHoursEstimate: null, isCompleted: false },
  { guid: DESIGN, name: 'Design', parentPhase: { guid: ROOT }, workHoursEstimate: 40, isCompleted: true, deadline: '2026-10-15' },
  // A parent whose estimate Severa rolled up from its subphases: counted once, not twice.
  { guid: BUILD, name: 'Build', parentPhase: { guid: ROOT }, workHoursEstimate: 120, isCompleted: false },
  { guid: BUILD_FRONT, name: 'Frontend', parentPhase: { guid: BUILD }, workHoursEstimate: 70, isCompleted: false },
  { guid: BUILD_BACK, name: 'Backend', parentPhase: { guid: BUILD }, workHoursEstimate: 50, isCompleted: false },
];

function hour(phase: string, eventDate: string, quantity: number, extra: Record<string, unknown> = {}) {
  return {
    guid: `eeeeeeee-0000-4000-8000-${String(Math.round(quantity * 100)).padStart(12, '0')}`,
    eventDate,
    quantity,
    phase: { guid: phase, name: 'ignored' },
    user: { guid: USER_1 },
    billableStatus: 'Billable',
    invoice: null,
    ...extra,
  };
}

const page1 = [
  hour(DESIGN, '2026-10-01', 7.5, { invoice: { guid: INVOICE } }),
  hour(DESIGN, '2026-10-02', 30, { invoice: { guid: INVOICE } }),
  hour(BUILD_FRONT, '2026-11-03', 37.5),
];
const page2 = [
  hour(BUILD_FRONT, '2026-11-04', 40.25, { user: { guid: USER_2 } }),
  hour(BUILD_BACK, '2026-11-05', 12, { billableStatus: 'NotBillable', user: { guid: USER_2 } }),
  hour(BUILD_BACK, '2026-11-30', 0.1),
  hour(BUILD_BACK, '2026-11-30', 0.2),
];

function json(payload: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json', ...headers } });
}

/** A made-up Severa: the project, its phases and two pages of work hours (or `pages` pages that never end). */
function severa(options: { endless?: boolean; projectData?: unknown; phaseData?: unknown } = {}) {
  const urls: URL[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    urls.push(url);
    const path = url.pathname.replace(/^\/rest-api/, '');
    if (init?.method === 'POST' && path === '/v1/login/oauth/token') {
      return json({ access_token: ISSUED, token_type: 'Bearer', expires_in: 3600, scope: SEVERA_READ_SCOPE });
    }
    if (path === `/v1/projects/${PROJECT}`) return json(options.projectData ?? project);
    if (path === `/v1/projects/${PROJECT}/phaseswithhierarchy`) return json(options.phaseData ?? phases);
    if (path === `/v1/projects/${PROJECT}/workhours`) {
      if (options.endless) return json([hour(DESIGN, '2026-10-01', 1)], { NextPageToken: 'more' });
      return url.searchParams.get('pageToken') === 'p2' ? json(page2) : json(page1, { NextPageToken: 'p2' });
    }
    return new Response('not found', { status: 404 });
  });
  return { fetchImpl, urls };
}

function client(fetchImpl: typeof fetch): SeveraClient {
  return new SeveraClient({ accessToken: 'static-test-token-0001', credentialEnv: {}, baseUrl: BASE, fetchImpl, timeoutMs: 1000 });
}

describe('project hours summary', () => {
  it('sums every page, rolls up the estimate once and lists the phases most hours first', async () => {
    const { fetchImpl } = severa();
    const summary = await projectHoursSummary(client(fetchImpl), { projectGuid: PROJECT });
    expect(projectHoursOutputSchema.safeParse(summary).success).toBe(true);
    expect(summary).toEqual({
      project: {
        guid: PROJECT,
        name: 'Harbour Website',
        number: '1042',
        customerName: 'Nordlys Rådgivning ApS',
        isClosed: false,
        startDate: '2026-09-01',
        deadline: '2027-01-31',
      },
      period: { from: null, to: null },
      complete: true,
      totals: {
        hours: 127.55,
        billableHours: 115.55,
        nonBillableHours: 12,
        invoicedHours: 37.5,
        uninvoicedBillableHours: 78.05,
        estimateHours: 160,
        remainingHours: 32.45,
        estimateShare: 0.7972,
        entryCount: 7,
        peopleCount: 2,
        lastEventDate: '2026-11-30',
      },
      rowCount: 4,
      rows: [
        { phaseGuid: BUILD_FRONT, name: 'Frontend', isCompleted: false, deadline: null, hours: 77.75, billableHours: 77.75, estimateHours: 70, estimateShare: 1.1107 },
        { phaseGuid: DESIGN, name: 'Design', isCompleted: true, deadline: '2026-10-15', hours: 37.5, billableHours: 37.5, estimateHours: 40, estimateShare: 0.9375 },
        { phaseGuid: BUILD_BACK, name: 'Backend', isCompleted: false, deadline: null, hours: 12.3, billableHours: 0.3, estimateHours: 50, estimateShare: 0.246 },
        { phaseGuid: BUILD, name: 'Build', isCompleted: false, deadline: null, hours: 0, billableHours: 0, estimateHours: 120, estimateShare: 0 },
      ],
    });
  });

  it('counts an estimate set only on a parent, and has none when no phase has one', () => {
    const base = { name: 'x', isCompleted: null, deadline: null };
    expect(projectEstimate([
      { ...base, guid: 'r', parentGuid: null, estimate: null },
      { ...base, guid: 'a', parentGuid: 'r', estimate: 30 },
      { ...base, guid: 'a1', parentGuid: 'a', estimate: null },
      { ...base, guid: 'b', parentGuid: 'r', estimate: 10 },
    ])).toBe(40);
    expect(projectEstimate([{ ...base, guid: 'r', parentGuid: null, estimate: null }])).toBeNull();
    // A cycle in the parents does not loop.
    expect(projectEstimate([
      { ...base, guid: 'a', parentGuid: 'b', estimate: 5 },
      { ...base, guid: 'b', parentGuid: 'a', estimate: 7 },
    ])).toBeNull();
  });

  it('asks Severa for the period with the day after the end, and keeps only the days in it', async () => {
    const { fetchImpl, urls } = severa();
    const summary = await projectHoursSummary(client(fetchImpl), {
      projectGuid: PROJECT,
      eventDateStart: '2026-11-01',
      eventDateEnd: '2026-11-04',
    });
    const first = urls.find(url => url.pathname.endsWith('/workhours'))!;
    expect(first.searchParams.get('startDate')).toBe('2026-11-01');
    expect(first.searchParams.get('endDate')).toBe('2026-11-05');
    expect(first.searchParams.get('rowCount')).toBe('100');
    expect(summary.period).toEqual({ from: '2026-11-01', to: '2026-11-04' });
    expect(summary.totals).toMatchObject({ hours: 77.75, entryCount: 2, lastEventDate: '2026-11-04', estimateHours: 160 });
    expect(summary.complete).toBe(true);
  });

  it('is not complete when the page limit is reached, and says so', async () => {
    const { fetchImpl, urls } = severa({ endless: true });
    const summary = await projectHoursSummary(client(fetchImpl), { projectGuid: PROJECT });
    expect(summary.complete).toBe(false);
    expect(summary.totals.entryCount).toBe(MAX_WORK_HOUR_PAGES);
    expect(urls.filter(url => url.pathname.endsWith('/workhours'))).toHaveLength(MAX_WORK_HOUR_PAGES);
  });

  it('gives null, never leaves a value out, when Severa gives little', async () => {
    const { fetchImpl } = severa({ projectData: {}, phaseData: [] });
    const summary = await projectHoursSummary(client(fetchImpl), { projectGuid: PROJECT });
    expect(projectHoursOutputSchema.safeParse(summary).success).toBe(true);
    expect(summary.project).toEqual({ guid: PROJECT, name: null, number: null, customerName: null, isClosed: null, startDate: null, deadline: null });
    expect(summary.totals).toMatchObject({ estimateHours: null, remainingHours: null, estimateShare: null });
    // Hours on phases Severa did not list still count, under the phase id.
    expect(summary.rows[0]).toMatchObject({ phaseGuid: BUILD_FRONT, name: BUILD_FRONT, estimateHours: null, estimateShare: null });
  });
  it('gives the plain share hours / estimate, also when corrections leave net negative hours', async () => {
    const { fetchImpl } = severa({
      phaseData: [{ guid: DESIGN, name: 'Design', parentPhase: null, workHoursEstimate: 10 }],
    });
    const only = vi.fn<typeof fetch>(async (input, init) => {
      if (new URL(String(input)).pathname.endsWith('/workhours')) return json([hour(DESIGN, '2026-10-01', -5)]);
      return fetchImpl(input, init);
    });
    const summary = await projectHoursSummary(client(only), { projectGuid: PROJECT });
    expect(projectHoursOutputSchema.safeParse(summary).success).toBe(true);
    expect(summary.totals).toMatchObject({ hours: -5, estimateHours: 10, remainingHours: 15, estimateShare: -0.5 });
    expect(summary.rows[0]).toMatchObject({ phaseGuid: DESIGN, hours: -5, estimateShare: -0.5 });
  });
});

describe('project hours summary: the fixed form', () => {
  it('is listed in the catalog with its outputSchema, and only that tool has one', () => {
    const entry = severaToolCatalog.find(tool => tool.name === 'project_hours_summary')!;
    expect(entry.riskLevel).toBe('read');
    expect(entry.broad).toBe(false);
    expect(entry.outputSchema).toMatchObject({ type: 'object', additionalProperties: false });
    expect(Object.keys((entry.outputSchema as { properties: object }).properties)).toEqual([
      'project',
      'period',
      'complete',
      'totals',
      'rowCount',
      'rows',
    ]);
    expect(entry.inputSchema).toMatchObject({ required: ['projectGuid'] });
    for (const other of severaToolCatalog.filter(tool => tool.name !== 'project_hours_summary')) {
      expect(other.outputSchema, other.name).toBeUndefined();
    }
  });

  it('returns structuredContent in the form from the gateway, the same data as the text', async () => {
    const { fetchImpl } = severa();
    const gateway = createSeveraGateway({ clientId: ID, clientSecret: SECRET, baseUrl: BASE, fetchImpl });
    const result = await gateway.callTool('project_hours_summary', { projectGuid: PROJECT });
    expect(result.isError).toBeUndefined();
    expect(projectHoursOutputSchema.safeParse(result.structuredContent).success).toBe(true);
    const [summary, data] = result.content[0]!.text.split('\n\n');
    expect(summary).toBe('Severa project hours.');
    expect(JSON.parse(data!)).toEqual(result.structuredContent);
  });

  it('refuses a period that ends before it starts, and a date that is not a day', async () => {
    const { fetchImpl } = severa();
    const gateway = createSeveraGateway({ clientId: ID, clientSecret: SECRET, baseUrl: BASE, fetchImpl });
    const backwards = await gateway.callTool('project_hours_summary', {
      projectGuid: PROJECT,
      eventDateStart: '2026-11-30',
      eventDateEnd: '2026-11-01',
    });
    expect(backwards.isError).toBe(true);
    const notADay = await gateway.callTool('project_hours_summary', { projectGuid: PROJECT, eventDateEnd: '2026-02-30' });
    expect(notADay.isError).toBe(true);
    expect(notADay.content[0]!.text).toMatch(/^Invalid input for project_hours_summary/);
  });

  it('passes an answer that redaction took out of form on as text only, not as an error', async () => {
    // A phase estimate whose digits are a piece of the client secret: redacted to a string, so the data no longer fits
    // the form.
    const numericSecret = '8273645190827364';
    const { fetchImpl } = severa({
      phaseData: [{ guid: DESIGN, name: 'Design', parentPhase: null, workHoursEstimate: Number(numericSecret.slice(4, 10)) }],
    });
    const gateway = createSeveraGateway({ clientId: ID, clientSecret: numericSecret, baseUrl: BASE, fetchImpl });
    const result = await gateway.callTool('project_hours_summary', { projectGuid: PROJECT });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toBeUndefined();
    expect(result.content[0]!.text).toBe(OUTPUT_NOT_IN_FORM_NOTE);
    expect(JSON.parse(result.content[1]!.text)).toMatchObject({ complete: true });
    expect(JSON.stringify(result)).not.toContain(numericSecret.slice(4, 10));
  });

  it('gives an answer out of form as text only behind the note, marked as an error for the protocol', () => {
    const schema = z.strictObject({ hours: z.number() });
    expect(fixedFormResult(schema, { hours: 2 })).toEqual({
      content: [{ type: 'text', text: JSON.stringify({ hours: 2 }, null, 2) }],
      structuredContent: { hours: 2 },
    });
    const out = fixedFormResult(schema, { hours: '2' });
    expect(out).not.toHaveProperty('structuredContent');
    expect(out.isError).toBe(true);
    expect(out.content.map(block => block.text)).toEqual([OUTPUT_NOT_IN_FORM_NOTE, JSON.stringify({ hours: '2' }, null, 2)]);
  });

  it('declares the form on the MCP server, whose client accepts the answer', async () => {
    const { fetchImpl } = severa();
    const server = new McpServer({ name: 'severa-test', version: '0.0.0' });
    registerSeveraTools(server, client(fetchImpl));
    const mcp = new Client({ name: 'test-client', version: '0.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), mcp.connect(clientSide)]);
    const listed = (await mcp.listTools()).tools.find(tool => tool.name === 'severa_project_hours_summary')!;
    expect(listed.outputSchema).toMatchObject({ type: 'object' });
    expect(listed.annotations?.readOnlyHint).toBe(true);
    const result = await mcp.callTool({ name: 'severa_project_hours_summary', arguments: { projectGuid: PROJECT } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ complete: true, totals: { hours: 127.55 } });
    await mcp.close();
  });
});
