'use client'

import { Menu } from 'lucide-react'
import { Sidebar } from './Sidebar'
import { SidebarProvider, useSidebar } from './SidebarContext'
import { cn, getInitials } from '@/lib/utils'
import { LOGO_URL } from '@/lib/brand'
import type { AuthSession } from '@/types'
import { RealtimeProvider, useRealtimeSession } from '@/components/providers/RealtimeProvider'
import { WarehouseProvider } from '@/components/providers/WarehouseProvider'

interface DashboardShellProps {
  session: AuthSession
  children: React.ReactNode
}

const mobileRoleLabel: Record<string, string> = {
  super_admin: 'Super Admin',
  admin: 'Admin',
  payroll: 'Payroll',
}

function DashboardShellContent({ children }: { children: React.ReactNode }) {
  const { isCollapsed, toggle, isMobileOpen, openMobile, closeMobile } = useSidebar()
  const { session: liveSession } = useRealtimeSession()

  return (
    <div className="flex h-[100dvh] bg-[#F4F6FA] overflow-hidden">
      <Sidebar
        session={liveSession}
        isCollapsed={isCollapsed}
        onToggle={toggle}
        isMobileOpen={isMobileOpen}
        onMobileClose={closeMobile}
      />
      <main
        className={cn(
          'flex-1 flex flex-col overflow-y-auto transition-all duration-300 min-w-0 bg-[#F4F6FA]',
          isCollapsed ? 'lg:ml-16' : 'lg:ml-72'
        )}
      >
        {/* Mobile Top Navigation Bar */}
        <div className="lg:hidden sticky top-0 z-30 h-14 bg-white/95 backdrop-blur-md border-b border-[#E1E6EF] px-4 flex items-center justify-between flex-shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={openMobile}
              className="w-10 h-10 -ml-1.5 flex items-center justify-center rounded-xl text-[#16233D] hover:bg-[#F4F6FA] active:bg-[#EEF3FC] transition-colors flex-shrink-0"
              aria-label="เปิดเมนูนำทาง"
            >
              <Menu size={22} />
            </button>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={LOGO_URL} alt="DEMS logo" className="w-7 h-7 object-contain flex-shrink-0" />
            <span className="font-extrabold text-[#16233D] text-base tracking-tight truncate">
              DEMS
            </span>
          </div>

          <div className="flex items-center gap-2 flex-shrink-0">
            {liveSession?.role && (
              <span className="text-[11px] font-semibold px-2.5 py-1 rounded-full bg-[#EEF3FC] text-[#2558B8]">
                {mobileRoleLabel[liveSession.role] || liveSession.role}
              </span>
            )}
            <div
              className={cn(
                'w-8 h-8 rounded-full flex items-center justify-center text-white text-xs font-bold shadow-sm',
                liveSession?.role === 'super_admin' ? 'bg-[#7C3AED]' : 'bg-[#2E6FE0]'
              )}
            >
              {liveSession?.name ? getInitials(liveSession.name) : 'U'}
            </div>
          </div>
        </div>

        {children}
      </main>
    </div>
  )
}

export function DashboardShell({ session, children }: DashboardShellProps) {
  return (
    <RealtimeProvider initialSession={session}>
      <WarehouseProvider>
        <SidebarProvider>
          <DashboardShellContent>{children}</DashboardShellContent>
        </SidebarProvider>
      </WarehouseProvider>
    </RealtimeProvider>
  )
}


