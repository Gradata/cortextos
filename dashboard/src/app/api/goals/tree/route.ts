// Adapted from paperclipai/paperclip (MIT) — server/src/routes/goals.ts
// Returns a hierarchical tree of goals for the given org from the `goals`
// table (added in the budgets port). Empty array on first call is fine —
// goals are inserted by other surfaces; this route is read-only.

import { NextRequest } from 'next/server';
import { db } from '@/lib/db';

export const dynamic = 'force-dynamic';

const ORG_RE = /^[a-z0-9_-]+$/i;

export interface GoalRow {
  id: string;
  org: string;
  title: string;
  description: string | null;
  level: string;
  status: string;
  parent_id: string | null;
  owner_agent: string | null;
  created_at: string;
  updated_at: string;
}

export interface GoalNode extends GoalRow {
  children: GoalNode[];
}

/**
 * GET /api/goals/tree?org=<org>
 * Returns { goals: GoalNode[] } — root goals (parent_id NULL or pointing
 * to a goal outside the org) with nested `children`.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const orgParam = searchParams.get('org');
  if (orgParam && !ORG_RE.test(orgParam)) {
    return Response.json({ error: 'invalid org' }, { status: 400 });
  }
  const org = orgParam ?? 'default';

  try {
    const rows = db
      .prepare(
        `SELECT id, org, title, description, level, status, parent_id, owner_agent, created_at, updated_at
         FROM goals
         WHERE org = ?
         ORDER BY created_at ASC`,
      )
      .all(org) as GoalRow[];

    const byId = new Map<string, GoalNode>();
    for (const row of rows) {
      byId.set(row.id, { ...row, children: [] });
    }

    const roots: GoalNode[] = [];
    for (const node of byId.values()) {
      if (node.parent_id && byId.has(node.parent_id)) {
        byId.get(node.parent_id)!.children.push(node);
      } else {
        roots.push(node);
      }
    }

    return Response.json({ org, goals: roots });
  } catch (err) {
    console.error('[api/goals/tree] error:', err);
    return Response.json({ error: 'Failed to load goals' }, { status: 500 });
  }
}
