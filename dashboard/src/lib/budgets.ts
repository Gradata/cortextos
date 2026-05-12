// Adapted from paperclipai/paperclip (MIT) — server/src/services/budgets.ts
// Slim port: monthly per-agent budgets. Drops auto-pause + incidents table —
// enforcement in v1 is log + Telegram alert at warn% and 100% only.

import crypto from 'crypto';
import { execFile } from 'child_process';
import path from 'path';
import { db } from '@/lib/db';
import { CTX_FRAMEWORK_ROOT } from '@/lib/config';

export interface BudgetPolicyRow {
  id: string;
  org: string;
  scope_type: string; // 'agent' for now
  scope_id: string;
  window_kind: string; // 'monthly'
  amount_cents: number;
  warn_percent: number;
  notify_enabled: number;
  last_alert_threshold: number;
  last_alert_window_start: string | null;
  created_at: string;
  updated_at: string;
}

export interface CostEventInput {
  org: string;
  agent: string;
  model: string;
  provider?: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  costCents: number;
  occurredAt?: Date;
  goalId?: string | null;
  taskId?: string | null;
}

export interface BudgetStatus {
  scope_type: string;
  scope_id: string;
  amount_cents: number;
  observed_cents: number;
  warn_percent: number;
  pct: number;
  status: 'ok' | 'warning' | 'over';
}

// ---------------------------------------------------------------------------
// Window math
// ---------------------------------------------------------------------------

function currentMonthWindow(now = new Date()) {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const start = new Date(Date.UTC(y, m, 1));
  const end = new Date(Date.UTC(y, m + 1, 1));
  return { start, end };
}

function windowFor(kind: string, now = new Date()) {
  // Only monthly in v1 — placeholder for daily/weekly future expansion.
  if (kind === 'monthly') return currentMonthWindow(now);
  return currentMonthWindow(now);
}

function isoOrNull(d: Date | null | undefined): string | null {
  return d ? d.toISOString() : null;
}

// ---------------------------------------------------------------------------
// Cost event writer
// ---------------------------------------------------------------------------

export function recordCostEvent(input: CostEventInput): string {
  const id = crypto.randomUUID();
  const occurredAt = (input.occurredAt ?? new Date()).toISOString();
  db.prepare(
    `INSERT INTO cost_events
     (id, org, agent, goal_id, task_id, provider, model,
      input_tokens, cached_input_tokens, output_tokens, cost_cents, occurred_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.org,
    input.agent,
    input.goalId ?? null,
    input.taskId ?? null,
    input.provider ?? 'anthropic',
    input.model,
    input.inputTokens ?? 0,
    input.cachedInputTokens ?? 0,
    input.outputTokens ?? 0,
    Math.round(input.costCents),
    occurredAt,
  );

  // Fire-and-forget budget threshold check
  try {
    void checkAgentBudget(input.org, input.agent);
  } catch (e) {
    console.error('[budgets] check failed:', e);
  }
  return id;
}

// ---------------------------------------------------------------------------
// Policy CRUD
// ---------------------------------------------------------------------------

export function getAgentPolicy(org: string, agent: string): BudgetPolicyRow | null {
  return (
    (db
      .prepare(
        `SELECT * FROM budget_policies
         WHERE org = ? AND scope_type = 'agent' AND scope_id = ?
         LIMIT 1`,
      )
      .get(org, agent) as BudgetPolicyRow | undefined) ?? null
  );
}

export function upsertAgentPolicy(
  org: string,
  agent: string,
  amountCents: number,
  warnPercent = 80,
): BudgetPolicyRow {
  const existing = getAgentPolicy(org, agent);
  const now = new Date().toISOString();
  if (existing) {
    db.prepare(
      `UPDATE budget_policies
       SET amount_cents = ?, warn_percent = ?, updated_at = ?
       WHERE id = ?`,
    ).run(amountCents, warnPercent, now, existing.id);
    return getAgentPolicy(org, agent)!;
  }
  const id = crypto.randomUUID();
  db.prepare(
    `INSERT INTO budget_policies
     (id, org, scope_type, scope_id, window_kind, amount_cents, warn_percent,
      notify_enabled, last_alert_threshold, created_at, updated_at)
     VALUES (?, ?, 'agent', ?, 'monthly', ?, ?, 1, 0, ?, ?)`,
  ).run(id, org, agent, amountCents, warnPercent, now, now);
  return getAgentPolicy(org, agent)!;
}

// ---------------------------------------------------------------------------
// Observed spend + status
// ---------------------------------------------------------------------------

export function observedAgentSpendCents(
  org: string,
  agent: string,
  now = new Date(),
): number {
  const { start, end } = currentMonthWindow(now);
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(cost_cents), 0) AS total
       FROM cost_events
       WHERE org = ? AND agent = ?
         AND occurred_at >= ? AND occurred_at < ?`,
    )
    .get(org, agent, start.toISOString(), end.toISOString()) as { total: number };
  return row.total ?? 0;
}

export function agentBudgetStatus(org: string, agent: string): BudgetStatus | null {
  const policy = getAgentPolicy(org, agent);
  if (!policy || policy.amount_cents <= 0) return null;
  const observed = observedAgentSpendCents(org, agent);
  const pct = observed / policy.amount_cents;
  let status: BudgetStatus['status'] = 'ok';
  if (observed >= policy.amount_cents) status = 'over';
  else if (observed >= Math.ceil((policy.amount_cents * policy.warn_percent) / 100))
    status = 'warning';
  return {
    scope_type: policy.scope_type,
    scope_id: policy.scope_id,
    amount_cents: policy.amount_cents,
    observed_cents: observed,
    warn_percent: policy.warn_percent,
    pct,
    status,
  };
}

// ---------------------------------------------------------------------------
// Daily spend per agent (used by /api/analytics/cost)
// ---------------------------------------------------------------------------

export interface DailyAgentSpendRow {
  date: string;
  agent: string;
  cost_cents: number;
}

export function dailySpendByAgent(org: string | null, days = 30): DailyAgentSpendRow[] {
  const since = new Date();
  since.setUTCDate(since.getUTCDate() - days);
  const sinceIso = since.toISOString();
  const orgFilter = org ? 'AND org = ?' : '';
  const stmt = db.prepare(
    `SELECT substr(occurred_at, 1, 10) AS date, agent,
            CAST(SUM(cost_cents) AS INTEGER) AS cost_cents
     FROM cost_events
     WHERE occurred_at >= ? ${orgFilter}
     GROUP BY date, agent
     ORDER BY date ASC, agent ASC`,
  );
  const rows = (org ? stmt.all(sinceIso, org) : stmt.all(sinceIso)) as DailyAgentSpendRow[];
  return rows;
}

// ---------------------------------------------------------------------------
// Alerting via cortextos bus send-telegram
// ---------------------------------------------------------------------------

/**
 * Check agent budget after a write. Fires a Telegram alert via the cortextos
 * bus when crossing 80% or 100% for the first time in the window. Idempotent
 * per (policy, window, threshold) — uses last_alert_threshold to suppress
 * repeats.
 */
export async function checkAgentBudget(org: string, agent: string): Promise<void> {
  const status = agentBudgetStatus(org, agent);
  if (!status) return;
  const policy = getAgentPolicy(org, agent);
  if (!policy || !policy.notify_enabled) return;

  const { start } = currentMonthWindow();
  const startIso = start.toISOString();

  // If window rolled over since last alert, reset threshold tracking.
  let lastThreshold = policy.last_alert_threshold;
  if (policy.last_alert_window_start !== startIso) {
    lastThreshold = 0;
    db.prepare(
      `UPDATE budget_policies SET last_alert_threshold = 0, last_alert_window_start = ? WHERE id = ?`,
    ).run(startIso, policy.id);
  }

  const pctInt = Math.floor(status.pct * 100);
  let crossed = 0;
  if (pctInt >= 100 && lastThreshold < 100) crossed = 100;
  else if (pctInt >= policy.warn_percent && lastThreshold < policy.warn_percent)
    crossed = policy.warn_percent;
  if (crossed === 0) return;

  const dollars = (status.observed_cents / 100).toFixed(2);
  const cap = (status.amount_cents / 100).toFixed(2);
  const verb = crossed >= 100 ? 'OVER' : 'WARN';
  const msg = `[budget ${verb}] ${agent} (${org}): $${dollars} / $${cap} this month (${pctInt}%)`;
  console.warn('[budgets]', msg);

  try {
    await sendTelegramAlert(msg);
  } catch (e) {
    console.error('[budgets] telegram send failed:', e);
  }

  db.prepare(`UPDATE budget_policies SET last_alert_threshold = ?, updated_at = ? WHERE id = ?`).run(
    crossed,
    new Date().toISOString(),
    policy.id,
  );
}

function sendTelegramAlert(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const busScript = path.join(CTX_FRAMEWORK_ROOT, 'bus', 'send-telegram');
    execFile(busScript, [text], { timeout: 10_000 }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}
