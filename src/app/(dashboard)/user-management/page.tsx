import { redirect } from 'next/navigation'
import { getSession } from '@/lib/auth/session'
import {
  canAccessUserManagement,
  isSuperAdminSession,
} from '@/lib/auth/user-management-auth'
import { Topbar } from '@/components/layout/Topbar'
import { UserManagementClient } from './UserManagementClient'

export default async function UserManagementPage() {
  const session = await getSession()

  if (!session || !canAccessUserManagement(session)) {
    redirect('/overview')
  }

  const isSuperAdmin = isSuperAdminSession(session)

  return (
    <div className="flex-1 flex flex-col min-w-0">
      <Topbar
        session={session}
        title="จัดการผู้ใช้งาน"
        subtitle={
          isSuperAdmin
            ? 'สร้างบัญชีผู้ใช้งานและกำหนด Role / คลังที่สังกัด'
            : 'สร้างและจัดการบัญชี Admin ตามคลังสินค้าที่คุณมีสิทธิ์เข้าถึง'
        }
      />
      <div className="flex-1 px-4 sm:px-6 lg:px-8 pb-8">
        <UserManagementClient initialSession={session} />
      </div>
    </div>
  )
}
