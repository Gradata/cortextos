// Adapted from paperclipai/paperclip (MIT) — ui/src/components/MobileBottomNav.tsx
// Verbatim port, refit to cortextOS:
//   - lucide-react icons preserved
//   - paperclip's @/lib/router → next/navigation + next/link
//   - paperclip's CompanyContext/DialogContext/useInboxBadge removed; this nav
//     is route-driven only and uses cortextOS routes: /, /agents, /tasks, /settings
//   - Tailwind classes kept verbatim (cortextOS uses tailwind w/ same tokens)

'use client';

import { useMemo } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { House, ListTodo, Users, Settings } from 'lucide-react';
import { cn } from '@/lib/utils';

interface MobileBottomNavProps {
  visible?: boolean;
}

interface MobileNavLinkItem {
  to: string;
  label: string;
  icon: typeof House;
  badge?: number;
}

const ROUTES: MobileNavLinkItem[] = [
  { to: '/', label: 'Home', icon: House },
  { to: '/agents', label: 'Agents', icon: Users },
  { to: '/tasks', label: 'Tasks', icon: ListTodo },
  { to: '/settings', label: 'Settings', icon: Settings },
];

export function MobileBottomNav({ visible = true }: MobileBottomNavProps) {
  const pathname = usePathname();
  const items = useMemo(() => ROUTES, []);

  function isActive(to: string) {
    if (to === '/') return pathname === '/';
    return pathname?.startsWith(to) ?? false;
  }

  return (
    <nav
      className={cn(
        'fixed bottom-0 left-0 right-0 z-30 border-t border-border bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/85 transition-transform duration-200 ease-out md:hidden pb-[env(safe-area-inset-bottom)]',
        visible ? 'translate-y-0' : 'translate-y-full',
      )}
      aria-label="Mobile navigation"
    >
      <div className="grid h-16 grid-cols-4 px-1">
        {items.map((item) => {
          const Icon = item.icon;
          const active = isActive(item.to);
          return (
            <Link
              key={item.label}
              href={item.to}
              className={cn(
                'relative flex min-w-0 flex-col items-center justify-center gap-1 rounded-md text-[10px] font-medium transition-colors',
                active
                  ? 'text-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <span className="relative">
                <Icon className={cn('h-[18px] w-[18px]', active && 'stroke-[2.3]')} />
                {item.badge != null && item.badge > 0 && (
                  <span className="absolute -right-2 -top-2 rounded-full bg-primary px-1.5 py-0.5 text-[10px] leading-none text-primary-foreground">
                    {item.badge > 99 ? '99+' : item.badge}
                  </span>
                )}
              </span>
              <span className="truncate">{item.label}</span>
            </Link>
          );
        })}
      </div>
    </nav>
  );
}
