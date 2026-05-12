// Adapted from paperclipai/paperclip (MIT) — server/src/routes/costs.ts
// Returns daily spend per agent + each agent's monthly budget status.
// Reads from the cost_events table (Paperclip port) — falls back to empty
// arrays when no events have been recorded yet.

import { NextRequest } from 'next/server';
import fs from 'fs';
import path from 'path';
import {
  dailySpendByAgent,
  agentBudgetStatus,
  getAgentPolicy,
  upsertAgentPolicy,
} from '@/lib/budgets';
import { getAllAgents, CTX_FRAMEWORK_ROOT } from '@/lib/config';

export const dynamic = 'force-dynamic';

const ORG_RE = /^[a-z0-9_-]+$/i;

/**
 * GET /api/analytics/cost?org=&days=30
 * Response shape:
 *   {
 *     days: number,
 *     daily: [{ date, agent, cost_cents }],
 *     budgets: [{ agent, org, amount_cents, observed_cents, warn_percent, status, pct }]
 *   }
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const orgParam = searchParams.get('org');
  if (orgParam && !ORG_RE.test(orgParam)) {
    return Response.json({ error: 'invalid org' }, { status: 400 });
  }
  const org = orgParam ?? null;
  const days = Math.min(parseInt(searchParams.get('days') ?? '30', 10) || 30, 365);

  try {
    // Sync `budget_usd_monthly` from each agent's config.json into the
    // budget_policies table. This makes config.json the source of truth and
    // means the dashboard never needs a separate budgets CRUD UI in v1.
    const agents = getAllAgents().filter((a) => !org || a.org === org);
    for (const a of agents) {
      try {
        const cfgPath = path.join(
          CTX_FRAMEWORK_ROOT,
          'orgs',
          a.org,
          'agents',
          a.name,
          'config.json',
        );
        if (!fs.existsSync(cfgPath)) continue;
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as {
          budget_usd_monthly?: number;
        };
        if (typeof cfg.budget_usd_monthly === 'number' && cfg.budget_usd_monthly > 0) {
          const desired = Math.round(cfg.budget_usd_monthly * 100);
          const existing = getAgentPolicy(a.org, a.name);
          if (!existing || existing.amount_cents !== desired) {
            upsertAgentPolicy(a.org, a.name, desired);
          }
        }
      } catch {
        // skip individual agent failures
      }
    }

    const daily = dailySpendByAgent(org, days);

    const budgets = agents
      .map((a) => {
        const policy = getAgentPolicy(a.org, a.name);
        const status = agentBudgetStatus(a.org, a.name);
        if (!policy) return null;
        return {
          agent: a.name,
          org: a.org,
          amount_cents: policy.amount_cents,
          observed_cents: status?.observed_cents ?? 0,
          warn_percent: policy.warn_percent,
          pct: status?.pct ?? 0,
          status: status?.status ?? 'ok',
        };
      })
      .filter((b): b is NonNullable<typeof b> => b !== null);

    return Response.json({ days, daily, budgets });
  } catch (err) {
    console.error('[api/analytics/cost] error:', err);
    return Response.json({ error: 'Failed to load cost data' }, { status: 500 });
  }
}
