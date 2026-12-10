import { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { lazyWithRetry } from '../utils/lazyWithRetry'
import { BarChart3, Bell, CalendarCheck, ChevronDown, CircleDollarSign, ClipboardList, FileText, Gauge, House, LayoutDashboard, LogOut, MapPin, Menu, MessageSquare, PanelLeftClose, PanelLeftOpen, Receipt, Repeat, Settings2, ShieldCheck, Tag, Truck, UserRound, Users, Wallet, X } from 'lucide-react'
import { useAuthStore } from '../stores/authStore'
import { type WorkspaceRole } from '../stores/navigationStore'
import { useAppNavigation } from '../routing/useAppNavigation'
import { WorkspaceContentSkeleton } from '../components/ScreenSkeleton'
import { ProfileDialog } from '../components/ProfileDialog'
import { useVendorOfflineSync } from '../hooks/useVendorData'
import { useFeatureFlags } from '../hooks/useFeatureFlags'
import { authApi } from '../api/auth'
import { performSignOutCleanup } from '../services/signOutCleanup'
import { workspaceContent as w } from '../content/workspace'
import { realtimeContent } from '../content/realtime'
import { useRealtimeNotificationStore } from '../stores/realtimeNotificationStore'
import { useVendorOrderRequestStore } from '../stores/vendorOrderRequestStore'
import { useAdminDashboardSummary } from '../hooks/useAdminData'
import { useRealtimeConnected } from '../stores/realtimeStore'
const WorkspaceContent = lazyWithRetry(() => import('./WorkspaceContent').then(({ WorkspaceContent: content }) => ({ default: content })))
const profileMenuEnabled = import.meta.env.VITE_PROFILE_MENU_ENABLED === 'true'

type NavItem = { label: string; icon: typeof House; key: string }
type NavGroup = { label: string; icon: typeof House; keys: string[] }
type RoleData = { caption: string; title: string; description: string; nav: NavItem[]; metrics: { label: string; value: string; note: string; icon: typeof ClipboardList }[] }
const adminNavGroups: NavGroup[] = [
  { label: w.navGroups.admin.bookingsDispatch, icon: ClipboardList, keys: ['live', 'bookings', 'notifications', 'complaints', 'alerts'] },
  { label: w.navGroups.admin.peopleFleet, icon: Users, keys: ['admin-users', 'customers', 'drivers', 'fleet', 'vendors'] },
  { label: w.navGroups.admin.financePromos, icon: Wallet, keys: ['finance', 'coupons', 'pricing'] },
  { label: w.navGroups.admin.reportsSetup, icon: Settings2, keys: ['reports', 'analytics', 'services', 'whatsapp-templates', 'sms-templates', 'email-templates'] },
]
const vendorNavGroups: NavGroup[] = [
  { label: w.navGroups.vendor.ordersSupport, icon: ClipboardList, keys: ['orders', 'complaints', 'notifications'] },
  { label: w.navGroups.vendor.servicesTeam, icon: Users, keys: ['services', 'location', 'vehicles', 'drivers', 'documents', 'attendance'] },
  { label: w.navGroups.vendor.earnings, icon: Wallet, keys: ['earnings'] },
]
const dispatcherNavGroups: NavGroup[] = [
  { label: w.navGroups.dispatcher.dispatchOperations, icon: ClipboardList, keys: ['live', 'bookings'] },
  { label: w.navGroups.dispatcher.reportsAlerts, icon: Bell, keys: ['reports', 'alerts'] },
]
const roleData: Record<WorkspaceRole, RoleData> = {
  customer: { caption: w.roles.customer.caption, title: w.roles.customer.title, description: w.roles.customer.description, nav: [{ label: w.nav.customer.overview, icon: House, key: 'overview' }, { label: w.nav.customer.bookings, icon: ClipboardList, key: 'bookings' }, { label: w.nav.customer.tracking, icon: MapPin, key: 'tracking' }, { label: w.nav.customer.addresses, icon: MapPin, key: 'addresses' }, { label: w.nav.customer.profile, icon: UserRound, key: 'profile' }, { label: w.nav.customer.wallet, icon: Wallet, key: 'wallet' }, { label: w.nav.customer.invoices, icon: Receipt, key: 'invoices' }, { label: w.nav.customer.notifications, icon: Bell, key: 'notifications' }, { label: w.nav.customer.support, icon: Bell, key: 'support' }, { label: w.nav.customer.contracts, icon: Repeat, key: 'contracts' }], metrics: [] },
  vendor: { caption: w.roles.vendor.caption, title: w.roles.vendor.title, description: w.roles.vendor.description, nav: [{ label: w.nav.vendor.overview, icon: LayoutDashboard, key: 'overview' }, { label: w.nav.vendor.orders, icon: ClipboardList, key: 'orders' }, { label: w.nav.vendor.services, icon: Gauge, key: 'services' }, { label: w.nav.vendor.location, icon: MapPin, key: 'location' }, { label: w.nav.vendor.vehicles, icon: Truck, key: 'vehicles' }, { label: w.nav.vendor.drivers, icon: Users, key: 'drivers' }, { label: w.nav.vendor.documents, icon: FileText, key: 'documents' }, { label: w.nav.vendor.attendance, icon: CalendarCheck, key: 'attendance' }, { label: w.nav.vendor.earnings, icon: CircleDollarSign, key: 'earnings' }, { label: w.nav.vendor.complaints, icon: Bell, key: 'complaints' }, { label: w.nav.vendor.notifications, icon: Bell, key: 'notifications' }], metrics: [] },
  admin: { caption: w.roles.admin.caption, title: w.roles.admin.title, description: w.roles.admin.description, nav: [{ label: w.nav.admin.overview, icon: LayoutDashboard, key: 'overview' }, { label: w.nav.admin.live, icon: MapPin, key: 'live' }, { label: w.nav.admin.bookings, icon: ClipboardList, key: 'bookings' }, { label: w.nav.admin.notifications, icon: Bell, key: 'notifications' }, { label: w.nav.admin.reports, icon: FileText, key: 'reports' }, { label: w.nav.admin.analytics, icon: BarChart3, key: 'analytics' }, { label: w.nav.admin.adminUsers, icon: ShieldCheck, key: 'admin-users' }, { label: w.nav.admin.customers, icon: Users, key: 'customers' }, { label: w.nav.admin.drivers, icon: UserRound, key: 'drivers' }, { label: w.nav.admin.fleet, icon: Truck, key: 'fleet' }, { label: w.nav.admin.vendors, icon: Users, key: 'vendors' }, { label: w.nav.admin.services, icon: Settings2, key: 'services' }, { label: w.nav.admin.pricing, icon: CircleDollarSign, key: 'pricing' }, { label: w.nav.admin.finance, icon: Wallet, key: 'finance' }, { label: w.nav.admin.complaints, icon: Bell, key: 'complaints' }, { label: w.nav.admin.alerts, icon: Bell, key: 'alerts' }, { label: w.nav.admin.coupons, icon: Tag, key: 'coupons' }, { label: w.nav.admin.whatsappTemplates, icon: MessageSquare, key: 'whatsapp-templates' }, { label: w.nav.admin.smsTemplates, icon: MessageSquare, key: 'sms-templates' }, { label: w.nav.admin.emailTemplates, icon: MessageSquare, key: 'email-templates' }, { label: w.nav.admin.systemHealth, icon: Settings2, key: 'system-health' }], metrics: [] },
  dispatcher: { caption: w.roles.dispatcher.caption, title: w.roles.dispatcher.title, description: w.roles.dispatcher.description, nav: [{ label: w.nav.dispatcher.overview, icon: LayoutDashboard, key: 'overview' }, { label: w.nav.dispatcher.live, icon: MapPin, key: 'live' }, { label: w.nav.dispatcher.bookings, icon: ClipboardList, key: 'bookings' }, { label: w.nav.dispatcher.reports, icon: FileText, key: 'reports' }, { label: w.nav.dispatcher.alerts, icon: Bell, key: 'alerts' }], metrics: [] },
  super_admin: { caption: w.roles.admin.caption, title: w.roles.admin.title, description: w.roles.admin.description, nav: [{ label: w.nav.admin.overview, icon: LayoutDashboard, key: 'overview' }, { label: w.nav.admin.live, icon: MapPin, key: 'live' }, { label: w.nav.admin.bookings, icon: ClipboardList, key: 'bookings' }, { label: w.nav.admin.notifications, icon: Bell, key: 'notifications' }, { label: w.nav.admin.reports, icon: FileText, key: 'reports' }, { label: w.nav.admin.analytics, icon: BarChart3, key: 'analytics' }, { label: w.nav.admin.adminUsers, icon: ShieldCheck, key: 'admin-users' }, { label: w.nav.admin.customers, icon: Users, key: 'customers' }, { label: w.nav.admin.drivers, icon: UserRound, key: 'drivers' }, { label: w.nav.admin.fleet, icon: Truck, key: 'fleet' }, { label: w.nav.admin.vendors, icon: Users, key: 'vendors' }, { label: w.nav.admin.services, icon: Settings2, key: 'services' }, { label: w.nav.admin.pricing, icon: CircleDollarSign, key: 'pricing' }, { label: w.nav.admin.finance, icon: Wallet, key: 'finance' }, { label: w.nav.admin.complaints, icon: Bell, key: 'complaints' }, { label: w.nav.admin.alerts, icon: Bell, key: 'alerts' }, { label: w.nav.admin.coupons, icon: Tag, key: 'coupons' }, { label: w.nav.admin.systemHealth, icon: Settings2, key: 'system-health' }], metrics: [] },
  ops: { caption: w.roles.admin.caption, title: w.roles.admin.title, description: w.roles.admin.description, nav: [{ label: w.nav.admin.overview, icon: LayoutDashboard, key: 'overview' }, { label: w.nav.admin.live, icon: MapPin, key: 'live' }, { label: w.nav.admin.bookings, icon: ClipboardList, key: 'bookings' }, { label: w.nav.admin.vendors, icon: Users, key: 'vendors' }, { label: w.nav.admin.fleet, icon: Truck, key: 'fleet' }, { label: w.nav.admin.customers, icon: Users, key: 'customers' }, { label: w.nav.admin.reports, icon: FileText, key: 'reports' }], metrics: [] },
  finance: { caption: w.roles.admin.caption, title: w.roles.admin.title, description: w.roles.admin.description, nav: [{ label: w.nav.admin.overview, icon: LayoutDashboard, key: 'overview' }, { label: w.nav.admin.finance, icon: Wallet, key: 'finance' }, { label: w.nav.admin.reports, icon: FileText, key: 'reports' }, { label: w.nav.admin.bookings, icon: ClipboardList, key: 'bookings' }], metrics: [] },
}

export default function WorkspaceScreen() {
  const { activeRole } = useAppNavigation()
  const { pathname } = useLocation()
  const { navigate } = useAppNavigation()
  const isAdminConsole = activeRole === 'admin' || activeRole === 'super_admin' || activeRole === 'ops' || activeRole === 'finance'
  const isFullAdminRole = activeRole === 'admin' || activeRole === 'super_admin'
  const adminSummaryQuery = useAdminDashboardSummary(isFullAdminRole)
  const realtimeConnected = useRealtimeConnected()
  useVendorOfflineSync(activeRole === 'vendor')
  const user = useAuthStore((state) => state.user)
  const profilePhotoQuery = useQuery({
    queryKey: ['profile-selfie', user?.id],
    queryFn: async ({ signal }) => (await authApi.profileSelfie(signal)).url,
    enabled: Boolean(user),
    retry: false,
    staleTime: 5 * 60 * 1000,
  })
  const featureFlags = useFeatureFlags()
  const walletEnabled = featureFlags.data?.wallet_enabled === true
  const data = roleData[activeRole]
  const navItems = data.nav.filter((item) =>
    (item.key !== 'wallet' || activeRole !== 'customer' || walletEnabled)
      && (item.key !== 'profile' || profileMenuEnabled),
  )
  const initialAdminItem = pathname.startsWith('/admin/tracking') ? 'live'
    : pathname.startsWith('/admin/orders') ? 'bookings'
    : pathname.startsWith('/admin/vendors') ? 'vendors'
    : pathname.startsWith('/admin/fleet') ? 'fleet'
    : pathname.startsWith('/admin/payments') ? 'finance'
    : pathname.startsWith('/admin/pricing') ? 'pricing'
    : pathname.startsWith('/admin/coupons') ? 'coupons'
    : pathname.startsWith('/admin/customers') ? 'customers'
    : pathname.startsWith('/admin/reports') ? 'reports'
    : pathname.startsWith('/admin/settings') ? 'system-health'
    : 'overview'
  const [activeItem, setActiveItem] = useState(() => (activeRole === 'vendor' && useVendorOrderRequestStore.getState().request ? 'orders' : pathname.startsWith('/admin/') ? initialAdminItem : 'overview'))
  const visibleActiveItem = activeRole === 'customer' && activeItem === 'wallet' && !walletEnabled
    ? 'overview'
    : activeItem
  const unreadRealtime = useRealtimeNotificationStore((state) => state.unread)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [failedProfilePhotoUrl, setFailedProfilePhotoUrl] = useState<string | null>(null)
  const initialAdminGroup = adminNavGroups.find((group) => group.keys.includes(initialAdminItem))
  const [expandedAdminGroups, setExpandedAdminGroups] = useState<Set<string>>(() => new Set(initialAdminGroup ? [initialAdminGroup.label] : []))
  const [notices, setNotices] = useState<Array<{ id: number; message: string }>>([])
  const noticeTimers = useRef(new Map<number, number>())
  const displayName = user?.name ?? (activeRole === 'admin' ? w.shell.displayName.admin : activeRole === 'dispatcher' ? w.shell.displayName.dispatcher : activeRole === 'vendor' ? w.shell.displayName.vendor : w.shell.displayName.customer)
  const navigationGroups = isAdminConsole ? adminNavGroups : activeRole === 'vendor' ? vendorNavGroups : dispatcherNavGroups
  const clearNoticeTimers = useCallback(() => {
    noticeTimers.current.forEach((timer) => window.clearTimeout(timer))
    noticeTimers.current.clear()
  }, [])
  useEffect(() => clearNoticeTimers, [clearNoticeTimers])
  const selectItem = useCallback((key: string) => { const selectedKey = key === 'wallet' && activeRole === 'customer' && !walletEnabled ? 'overview' : key; setActiveItem(selectedKey); if (selectedKey === 'notifications') useRealtimeNotificationStore.getState().clear(); const group = navigationGroups.find((item) => item.keys.includes(selectedKey)); if (group) setExpandedAdminGroups(new Set([group.label])); clearNoticeTimers(); setNotices([]); setSidebarOpen(false) }, [activeRole, clearNoticeTimers, navigationGroups, setSidebarOpen, walletEnabled])
  const addNotice = useCallback((message: string) => { const id = Date.now() + Math.random(); setNotices((current) => [...current.slice(-4), { id, message }]); const timer = window.setTimeout(() => { setNotices((current) => current.filter((notice) => notice.id !== id)); noticeTimers.current.delete(id) }, 5000); noticeTimers.current.set(id, timer) }, [])
  // const showWorkspaceOverview = useCallback(() => selectItem('overview'), [selectItem])
  useEffect(() => {
    const unsubscribe = useVendorOrderRequestStore.subscribe((state) => {
      if (state.request && activeRole === 'vendor') selectItem('orders')
    })
    // A pending order request belongs to this workspace session only.
    return () => {
      unsubscribe()
      useVendorOrderRequestStore.getState().clearRequest()
    }
  }, [activeRole, selectItem])
  const navigateContent = useCallback((screen: 'booking' | 'bookings' | 'offers' | 'home') => {
    if (screen === 'booking') return navigate('booking')
    selectItem(screen === 'home' ? 'overview' : screen)
  }, [navigate, selectItem])
  const logout = async () => {
    await authApi.logout().catch(() => undefined)
    await performSignOutCleanup()
    navigate('home')
  }
  const showWorkspaceOverview = useCallback(() => navigate('home'), [navigate])
  const renderNavItem = ({ label, icon: Icon, key }: NavItem) => {
    const count = key === 'bookings'
      ? adminSummaryQuery.data?.activeOrdersByStatus.pending_vendor
      : key === 'vendors' ? adminSummaryQuery.data?.pendingPartnerApplications : undefined
    const countLabel = key === 'bookings' ? 'unassigned orders' : 'pending applications'
    return <button className={visibleActiveItem === key ? 'is-active' : ''} aria-current={visibleActiveItem === key ? 'page' : undefined} key={key} onClick={() => key === 'profile' ? setProfileOpen(true) : selectItem(key)} title={sidebarCollapsed ? label : undefined}>
      <Icon size={16} /><span>{label}</span>
      {count !== undefined && count > 0 && <span className="nav-count-badge" aria-label={`${count} ${countLabel}`}>{count}</span>}
      {key === 'notifications' && unreadRealtime > 0 && <span className="nav-unread-badge" aria-label={realtimeContent.unreadLabel(unreadRealtime)}>{unreadRealtime}</span>}
    </button>
  }
  const renderNavGroups = (groups: NavGroup[]) => <>
    {navItems.filter((item) => item.key === 'overview').map(renderNavItem)}
    {groups.map((group) => {
      const GroupIcon = group.icon
      const isExpanded = expandedAdminGroups.has(group.label)
      const items = navItems.filter((item) => group.keys.includes(item.key))
      return <div className="workspace-nav-group" key={group.label}>
        <button className="workspace-nav-group-toggle" type="button" aria-expanded={isExpanded} onClick={() => setExpandedAdminGroups((current) => current.has(group.label) ? new Set() : new Set([group.label]))} title={sidebarCollapsed ? group.label : undefined}>
          <GroupIcon size={16} /><span>{group.label}</span>{!isExpanded && unreadRealtime > 0 && group.keys.includes('notifications') && <span className="nav-group-unread" role="img" aria-label={realtimeContent.unreadLabel(unreadRealtime)} />}<ChevronDown className="workspace-nav-group-chevron" size={14} />
        </button>
        <div className={`workspace-nav-group-items ${isExpanded ? 'is-expanded' : ''}`}>
          {items.map(renderNavItem)}
        </div>
      </div>
    })}
  </>
  return <section className={`workspace-app workspace-app-${activeRole} ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
    <aside className={`workspace-sidebar-new ${sidebarOpen ? 'is-open' : ''}`}>
      <div className="sidebar-brand"><button className="brand" onClick={showWorkspaceOverview} aria-label={w.shell.homeAria}><img className="brand-wordmark workspace-wordmark" src="/urban-tanker-wordmark-white.webp" width={380} height={59} decoding="async" alt={w.shell.brandAlt} /></button><button className="sidebar-collapse-toggle" onClick={() => setSidebarCollapsed(!sidebarCollapsed)} aria-label={sidebarCollapsed ? w.shell.expandSidebar : w.shell.collapseSidebar} title={sidebarCollapsed ? w.shell.expandSidebar : w.shell.collapseSidebar}>{sidebarCollapsed ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}</button><button className="sidebar-close" onClick={() => setSidebarOpen(false)} aria-label={w.shell.closeSidebar}><X size={17} /></button></div>
      <p className={`workspace-caption-new${isAdminConsole ? ' admin-console-label' : ''}`}>{isAdminConsole ? w.shell.adminConsole : data.caption}</p>
      <nav className={`workspace-nav-new${isAdminConsole ? ' workspace-nav-admin' : ''}`} aria-label={w.shell.workspacePagesAria(activeRole)}>
        {isAdminConsole
          ? renderNavGroups(navigationGroups)
          : navItems.map(renderNavItem)}
        {isAdminConsole && <div className="workspace-admin-bottom">
          {navItems.some((item) => item.key === 'system-health') && <div className="workspace-admin-settings">{renderNavItem({ label: w.nav.admin.settings, icon: Settings2, key: 'system-health' })}</div>}
          <div className={`workspace-live-status${realtimeConnected ? ' is-connected' : ''}`} role="status" aria-label={`${w.shell.liveStatus.label}: ${realtimeConnected ? w.shell.liveStatus.connected : w.shell.liveStatus.connecting}`}>
            <span className="workspace-live-status-dot" aria-hidden="true" />
            <div className="workspace-live-status-copy">
              <small>{w.shell.liveStatus.label}</small>
              <strong>{realtimeConnected ? w.shell.liveStatus.connected : w.shell.liveStatus.connecting}</strong>
              <span>{realtimeConnected ? w.shell.liveStatus.connectedDescription : w.shell.liveStatus.connectingDescription}</span>
            </div>
          </div>
        </div>}
      </nav>
      <p className="workspace-caption-new sidebar-footer-label">{w.shell.footerLabel}</p>
    </aside>
    {sidebarOpen && <button className="sidebar-backdrop" onClick={() => setSidebarOpen(false)} aria-label={w.shell.closeSidebar} />}
    <main className="workspace-main-new">
      <header className="workspace-topbar-new">
        <button className="sidebar-open" onClick={() => setSidebarOpen(true)} aria-label={w.shell.openSidebar}><Menu size={19} /></button>
        <span className="topbar-title">{visibleActiveItem === 'overview' ? data.title : data.nav.find((item) => item.key === visibleActiveItem)?.label}</span>
        <div className="topbar-identity">
          <button className="topbar-home" onClick={showWorkspaceOverview}>{w.shell.home}</button>
          <button className="workspace-profile-trigger" type="button" onClick={() => setProfileOpen(true)} aria-label={`Open ${displayName}'s profile`}><span className="workspace-avatar-new">{profilePhotoQuery.data && failedProfilePhotoUrl !== profilePhotoQuery.data ? <img src={profilePhotoQuery.data} alt="" onError={() => setFailedProfilePhotoUrl(profilePhotoQuery.data ?? null)} /> : displayName.slice(0, 1)}</span><span className="topbar-person">{displayName}</span></button>
          <button className="button button-quiet topbar-logout" onClick={logout}><LogOut size={14} /> {w.shell.logOut}</button>
        </div>
      </header>
      <div className="workspace-content-new">
        {visibleActiveItem === 'overview' && <><div className="workspace-heading-new"><div><p className="eyebrow">{data.caption}</p><h1>{data.description}</h1></div></div><div className="workspace-metrics-new">{data.metrics.map(({ label, value, note, icon: Icon }) => <article key={label}><span className="metric-icon"><Icon size={18} /></span><small>{label}</small><strong>{value}</strong><span className="metric-note">{note}</span></article>)}</div></>}
        <Suspense fallback={<WorkspaceContentSkeleton />}><WorkspaceContent role={activeRole} item={visibleActiveItem} onNavigate={navigateContent} onNotice={addNotice} /></Suspense>
        {notices.length > 0 && <div className="workspace-notice-stack" aria-live="polite">{notices.map((notice) => <p className="workspace-notice-global" role="status" key={notice.id}>{notice.message}</p>)}</div>}
      </div>
    </main>
    {profileOpen && user && <ProfileDialog user={user} initialPhotoUrl={profilePhotoQuery.data} onClose={() => setProfileOpen(false)} />}
  </section>
}
