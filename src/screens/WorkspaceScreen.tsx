import { Suspense, useCallback, useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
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
import { clearOfflineQueue } from '../services/offlineMutationQueue'
import { BOOKING_DRAFT_KEY, REPEAT_BOOKING_KEY } from '../constants/bookingDraft'
import { workspaceContent as w } from '../content/workspace'
import { realtimeContent } from '../content/realtime'
import { useRealtimeNotificationStore } from '../stores/realtimeNotificationStore'
import { useVendorOrderRequestStore } from '../stores/vendorOrderRequestStore'
const WorkspaceContent = lazyWithRetry(() => import('./WorkspaceContent').then(({ WorkspaceContent: content }) => ({ default: content })))
const profileMenuEnabled = import.meta.env.VITE_PROFILE_MENU_ENABLED === 'true'

type NavItem = { label: string; icon: typeof House; key: string }
type NavGroup = { label: string; icon: typeof House; keys: string[] }
type RoleData = { caption: string; title: string; description: string; nav: NavItem[]; metrics: { label: string; value: string; note: string; icon: typeof ClipboardList }[] }
const adminNavGroups: NavGroup[] = [
  { label: w.navGroups.admin.bookingsDispatch, icon: ClipboardList, keys: ['live', 'bookings', 'notifications', 'complaints', 'alerts'] },
  { label: w.navGroups.admin.peopleFleet, icon: Users, keys: ['admin-users', 'customers', 'drivers', 'fleet', 'vendors'] },
  { label: w.navGroups.admin.financePromos, icon: Wallet, keys: ['finance', 'coupons'] },
  { label: w.navGroups.admin.reportsSetup, icon: Settings2, keys: ['reports', 'analytics', 'services', 'system-health', 'whatsapp-templates', 'sms-templates', 'email-templates'] },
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
  admin: { caption: w.roles.admin.caption, title: w.roles.admin.title, description: w.roles.admin.description, nav: [{ label: w.nav.admin.overview, icon: LayoutDashboard, key: 'overview' }, { label: w.nav.admin.live, icon: MapPin, key: 'live' }, { label: w.nav.admin.bookings, icon: ClipboardList, key: 'bookings' }, { label: w.nav.admin.notifications, icon: Bell, key: 'notifications' }, { label: w.nav.admin.reports, icon: FileText, key: 'reports' }, { label: w.nav.admin.analytics, icon: BarChart3, key: 'analytics' }, { label: w.nav.admin.adminUsers, icon: ShieldCheck, key: 'admin-users' }, { label: w.nav.admin.customers, icon: Users, key: 'customers' }, { label: w.nav.admin.drivers, icon: UserRound, key: 'drivers' }, { label: w.nav.admin.fleet, icon: Truck, key: 'fleet' }, { label: w.nav.admin.vendors, icon: Users, key: 'vendors' }, { label: w.nav.admin.services, icon: Settings2, key: 'services' }, { label: w.nav.admin.finance, icon: Wallet, key: 'finance' }, { label: w.nav.admin.complaints, icon: Bell, key: 'complaints' }, { label: w.nav.admin.alerts, icon: Bell, key: 'alerts' }, { label: w.nav.admin.coupons, icon: Tag, key: 'coupons' }, { label: w.nav.admin.whatsappTemplates, icon: MessageSquare, key: 'whatsapp-templates' }, { label: w.nav.admin.smsTemplates, icon: MessageSquare, key: 'sms-templates' }, { label: w.nav.admin.emailTemplates, icon: MessageSquare, key: 'email-templates' }, { label: w.nav.admin.systemHealth, icon: Settings2, key: 'system-health' }], metrics: [] },
  dispatcher: { caption: w.roles.dispatcher.caption, title: w.roles.dispatcher.title, description: w.roles.dispatcher.description, nav: [{ label: w.nav.dispatcher.overview, icon: LayoutDashboard, key: 'overview' }, { label: w.nav.dispatcher.live, icon: MapPin, key: 'live' }, { label: w.nav.dispatcher.bookings, icon: ClipboardList, key: 'bookings' }, { label: w.nav.dispatcher.reports, icon: FileText, key: 'reports' }, { label: w.nav.dispatcher.alerts, icon: Bell, key: 'alerts' }], metrics: [] },
  deliveryPartner: { caption: 'DELIVERY PARTNER', title: 'Delivery Partner', description: 'Your delivery partner workspace is coming soon.', nav: [], metrics: [] },
}

export default function WorkspaceScreen() {
  const { activeRole } = useAppNavigation()
  const user = useAuthStore((state) => state.user)
  if (activeRole === 'deliveryPartner' || (activeRole === 'admin' && !user?.adminRole)) {
    return <BasicWorkspace role={activeRole} name={user?.name ?? 'Account'} />
  }
  return <OperationalWorkspaceScreen />
}

function BasicWorkspace({ role, name }: { role: 'deliveryPartner' | 'admin'; name: string }) {
  const { navigate } = useAppNavigation()
  const signOut = useAuthStore((state) => state.signOut)
  const title = role === 'admin' ? 'Admin access is not enabled' : 'Delivery Partner workspace'
  const description = role === 'admin'
    ? 'Your account is ready, but it does not have administrative privileges. Contact an existing administrator if you need access.'
    : 'Your account is ready. Delivery tools will be available here soon.'
  return <main className="limited-workspace">
    <header className="limited-workspace-header"><img src="/urban-tanker-wordmark-white.webp" width={190} height={30} alt="Urban Tanker" /><span>{name}</span><button className="button button-quiet" onClick={() => { signOut(); navigate('home', { replace: true }) }}>Log out</button></header>
    <section className="limited-workspace-card"><p className="eyebrow">{role === 'admin' ? 'ADMIN ACCOUNT' : 'DELIVERY PARTNER'}</p><h1>{title}</h1><p>{description}</p><button className="button button-primary" onClick={() => navigate('home')}>Back to Urban Tanker</button></section>
  </main>
}

function OperationalWorkspaceScreen() {
  const { activeRole } = useAppNavigation()
  const { navigate } = useAppNavigation()
  useVendorOfflineSync(activeRole === 'vendor')
  const user = useAuthStore((state) => state.user)
  const signOut = useAuthStore((state) => state.signOut)
  const queryClient = useQueryClient()
  const profilePhotoQuery = useQuery({
    queryKey: ['profile-selfie', user?.id],
    queryFn: async () => (await authApi.profileSelfie()).url,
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
  const [activeItem, setActiveItem] = useState(() => (activeRole === 'vendor' && useVendorOrderRequestStore.getState().request ? 'orders' : 'overview'))
  const visibleActiveItem = activeRole === 'customer' && activeItem === 'wallet' && !walletEnabled
    ? 'overview'
    : activeItem
  const unreadRealtime = useRealtimeNotificationStore((state) => state.unread)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [profileOpen, setProfileOpen] = useState(false)
  const [failedProfilePhotoUrl, setFailedProfilePhotoUrl] = useState<string | null>(null)
  const [expandedAdminGroups, setExpandedAdminGroups] = useState<Set<string>>(() => new Set())
  const [notices, setNotices] = useState<Array<{ id: number; message: string }>>([])
  const displayName = user?.name ?? (activeRole === 'admin' ? w.shell.displayName.admin : activeRole === 'dispatcher' ? w.shell.displayName.dispatcher : activeRole === 'vendor' ? w.shell.displayName.vendor : w.shell.displayName.customer)
  const navigationGroups = activeRole === 'admin' ? adminNavGroups : activeRole === 'vendor' ? vendorNavGroups : dispatcherNavGroups
  const selectItem = useCallback((key: string) => { const selectedKey = key === 'wallet' && activeRole === 'customer' && !walletEnabled ? 'overview' : key; setActiveItem(selectedKey); if (selectedKey === 'notifications') useRealtimeNotificationStore.getState().clear(); const group = navigationGroups.find((item) => item.keys.includes(selectedKey)); if (group) setExpandedAdminGroups(new Set([group.label])); setNotices([]); setSidebarOpen(false) }, [activeRole, navigationGroups, setSidebarOpen, walletEnabled])
  const addNotice = useCallback((message: string) => { const id = Date.now() + Math.random(); setNotices((current) => [...current.slice(-4), { id, message }]); window.setTimeout(() => setNotices((current) => current.filter((notice) => notice.id !== id)), 5000) }, [])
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
    queryClient.clear()
    clearOfflineQueue()
    sessionStorage.removeItem(BOOKING_DRAFT_KEY)
    sessionStorage.removeItem(REPEAT_BOOKING_KEY)
    signOut()
    navigate('home')
  }
  const showWorkspaceOverview = useCallback(() => navigate('home'), [navigate])
  const renderNavItem = ({ label, icon: Icon, key }: NavItem) => <button className={visibleActiveItem === key ? 'is-active' : ''} aria-current={visibleActiveItem === key ? 'page' : undefined} key={key} onClick={() => key === 'profile' ? setProfileOpen(true) : selectItem(key)} title={sidebarCollapsed ? label : undefined}><Icon size={16} /><span>{label}</span>{key === 'notifications' && unreadRealtime > 0 && <span className="nav-unread-badge" aria-label={realtimeContent.unreadLabel(unreadRealtime)}>{unreadRealtime}</span>}</button>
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
      <p className="workspace-caption-new">{data.caption}</p>
      <nav className="workspace-nav-new" aria-label={w.shell.workspacePagesAria(activeRole)}>
        {activeRole === 'admin' || activeRole === 'vendor' || activeRole === 'dispatcher'
          ? renderNavGroups(navigationGroups)
          : navItems.map(renderNavItem)}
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
