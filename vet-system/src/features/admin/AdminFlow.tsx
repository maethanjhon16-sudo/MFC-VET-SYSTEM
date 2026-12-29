import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../components/ui/Icon';
import {
  approveDoctorApplication,
  getAdminActivity,
  getDoctorApplications,
  getStaffAppointmentChangeRequests,
  getStaffAppointments,
  getStaffDoctors,
  markAdminActivityItemRead,
  markAdminActivityRead,
  type ActivityNotification,
  type DoctorApplication,
} from '../auth/api';
import { StaffAppointmentQueue } from '../appointments/StaffAppointmentQueue';
import { AccountRecovery } from './AccountRecovery';
import styles from './AdminFlow.module.css';

type AdminView = 'overview' | 'appointments' | 'doctors' | 'accounts' | 'activity';
type ActivityReadFilter = 'all' | 'unread';
type ActivityRoleFilter = 'all' | ActivityNotification['actorRole'];

function isActivityRoleFilter(value: string): value is ActivityRoleFilter {
  return value === 'all' || value === 'owner' || value === 'doctor' || value === 'admin' || value === 'system';
}

const NAV_ITEMS: { id: AdminView; label: string; icon: 'nav-home' | 'nav-calendar' | 'quick-file' | 'bell' | 'lock' }[] = [
  { id: 'overview', label: 'Overview', icon: 'nav-home' },
  { id: 'appointments', label: 'Appointments', icon: 'nav-calendar' },
  { id: 'doctors', label: 'Doctor approvals', icon: 'quick-file' },
  { id: 'accounts', label: 'Account recovery', icon: 'lock' },
  { id: 'activity', label: 'Activity & notifications', icon: 'bell' },
];

function initials(name: string): string {
  return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0] ?? '').join('').toUpperCase();
}

function formatWhen(value: string): string {
  return new Date(value).toLocaleString('en-PH', {
    timeZone: 'Asia/Manila',
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

function eventIcon(eventType: string): 'quick-calendar' | 'quick-chat' | 'quick-file' | 'quick-bag' | 'flask' {
  if (eventType.includes('appointment') || eventType === 'revisit_suggested') return 'quick-calendar';
  if (eventType === 'care_team_message') return 'quick-chat';
  if (eventType.includes('lab')) return 'flask';
  if (eventType.includes('order') || eventType === 'inventory_updated') return 'quick-bag';
  return 'quick-file';
}

function formatEventType(eventType: string): string {
  return eventType.split('_').map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`).join(' ');
}

function mergeLatestActivity(
  existing: ActivityNotification[],
  latest: ActivityNotification[],
): ActivityNotification[] {
  const latestIds = new Set(latest.map((event) => event.id));
  return [...latest, ...existing.filter((event) => !latestIds.has(event.id))];
}

export function AdminFlow({ adminName, onSignOut }: { adminName: string; onSignOut: () => void }) {
  const [view, setView] = useState<AdminView>('overview');
  const [viewHistory, setViewHistory] = useState<AdminView[]>([]);
  const [applications, setApplications] = useState<DoctorApplication[]>([]);
  const [events, setEvents] = useState<ActivityNotification[]>([]);
  const eventsRef = useRef<ActivityNotification[]>([]);
  const [pendingAppointments, setPendingAppointments] = useState(0);
  const [activeDoctors, setActiveDoctors] = useState(0);
  const [unreadCount, setUnreadCount] = useState(0);
  const [activityOffset, setActivityOffset] = useState(0);
  const [hasMoreActivity, setHasMoreActivity] = useState(false);
  const [loadingMoreActivity, setLoadingMoreActivity] = useState(false);
  const [activityReadFilter, setActivityReadFilter] = useState<ActivityReadFilter>('all');
  const [activityRoleFilter, setActivityRoleFilter] = useState<ActivityRoleFilter>('all');
  const [activityTypeFilter, setActivityTypeFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [savingRead, setSavingRead] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [applicationResult, activity, appointments, appointmentChanges, doctors] = await Promise.all([
        getDoctorApplications(),
        getAdminActivity(),
        getStaffAppointments(),
        getStaffAppointmentChangeRequests(),
        getStaffDoctors(),
      ]);
      setApplications(applicationResult.applications);
      const currentEvents = eventsRef.current;
      const currentIds = new Set(currentEvents.map((event) => event.id));
      const hasNewEvents = activity.events.some((event) => !currentIds.has(event.id));
      const updatedEvents = mergeLatestActivity(currentEvents, activity.events);
      eventsRef.current = updatedEvents;
      setEvents(updatedEvents);
      setActivityOffset(updatedEvents.length);
      if (currentEvents.length === 0) setHasMoreActivity(activity.hasMore);
      else if (hasNewEvents) setHasMoreActivity(true);
      setUnreadCount(activity.unreadCount);
      setPendingAppointments(appointments.appointments.length + appointmentChanges.requests.length);
      setActiveDoctors(doctors.doctors.length);
      setError(null);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Could not refresh the admin workspace.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible' && document.hasFocus()) void refresh();
    };
    const timer = window.setInterval(refreshIfVisible, 20_000);
    document.addEventListener('visibilitychange', refreshIfVisible);
    window.addEventListener('focus', refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshIfVisible);
      window.removeEventListener('focus', refreshIfVisible);
    };
  }, [refresh]);

  const approve = async (id: string) => {
    setSavingId(id);
    setError(null);
    setMessage(null);
    try {
      await approveDoctorApplication(id);
      setApplications((current) => current.filter((application) => application.id !== id));
      setMessage('Doctor account approved. They can now sign in.');
      await refresh();
    } catch (approveError) {
      setError(approveError instanceof Error ? approveError.message : 'Could not approve this doctor.');
    } finally {
      setSavingId(null);
    }
  };

  const loadMoreActivity = async () => {
    if (loadingMoreActivity || !hasMoreActivity) return;
    setLoadingMoreActivity(true);
    setError(null);
    try {
      const activity = await getAdminActivity(activityOffset);
      const currentEvents = eventsRef.current;
      const knownIds = new Set(currentEvents.map((event) => event.id));
      const updatedEvents = [
        ...currentEvents,
        ...activity.events.filter((event) => !knownIds.has(event.id)),
      ];
      eventsRef.current = updatedEvents;
      setEvents(updatedEvents);
      setActivityOffset(activity.nextOffset ?? activityOffset);
      setHasMoreActivity(activity.hasMore);
      setUnreadCount(activity.unreadCount);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Could not load older activity.');
    } finally {
      setLoadingMoreActivity(false);
    }
  };

  const markRead = async (event: ActivityNotification) => {
    if (event.readAt) return;
    setSavingRead(true);
    try {
      await markAdminActivityItemRead(event.id);
      const updatedEvents = eventsRef.current.map((item) =>
        item.id === event.id ? { ...item, readAt: new Date().toISOString() } : item,
      );
      eventsRef.current = updatedEvents;
      setEvents(updatedEvents);
      setUnreadCount((current) => Math.max(0, current - 1));
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : 'Could not mark this activity as read.');
    } finally {
      setSavingRead(false);
    }
  };

  const markAllRead = async () => {
    setSavingRead(true);
    setError(null);
    try {
      await markAdminActivityRead();
      const readAt = new Date().toISOString();
      const updatedEvents = eventsRef.current.map((event) => event.readAt ? event : { ...event, readAt });
      eventsRef.current = updatedEvents;
      setEvents(updatedEvents);
      setUnreadCount(0);
    } catch (readError) {
      setError(readError instanceof Error ? readError.message : 'Could not mark activity as read.');
    } finally {
      setSavingRead(false);
    }
  };

  const prioritizedEvents = useMemo(() => [...events].sort((left, right) => (
    Number(Boolean(left.readAt)) - Number(Boolean(right.readAt))
    || Date.parse(right.createdAt) - Date.parse(left.createdAt)
  )), [events]);
  const activityTypeOptions = useMemo(
    () => [...new Set(events.map((event) => event.eventType))].sort(),
    [events],
  );
  const visibleActivity = useMemo(() => prioritizedEvents.filter((event) => (
    (activityReadFilter === 'all' || !event.readAt)
    && (activityRoleFilter === 'all' || event.actorRole === activityRoleFilter)
    && (!activityTypeFilter || event.eventType === activityTypeFilter)
  )), [prioritizedEvents, activityReadFilter, activityRoleFilter, activityTypeFilter]);
  const hasActivityFilters = activityReadFilter !== 'all' || activityRoleFilter !== 'all' || activityTypeFilter !== '';
  const recentEvents = prioritizedEvents.slice(0, 5);
  const title = NAV_ITEMS.find((item) => item.id === view)?.label ?? 'Overview';
  const navigate = (nextView: AdminView) => {
    if (nextView === view) return;
    setViewHistory((current) => [...current, view]);
    setView(nextView);
  };
  const goBack = () => {
    setView(viewHistory.at(-1) ?? 'overview');
    setViewHistory((current) => current.slice(0, -1));
  };
  const canGoBack = viewHistory.length > 0 || view !== 'overview';

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <button type="button" className={styles.brand} onClick={() => navigate('overview')} aria-label="MFC PET LIFE admin home">
          <span className={styles.brandMark}><Icon name="mfc-logo" size={25} width={30} /></span>
          <span><b>MFC PET LIFE</b><small>CLINIC ADMINISTRATION</small></span>
        </button>
        <div className={styles.headerRight}>
          <button type="button" className={styles.notificationButton} aria-label={`${unreadCount} unread admin notifications`} onClick={() => navigate('activity')}>
            <Icon name="bell" size={20} />
            {unreadCount > 0 && <span className={styles.notificationBadge}>{unreadCount > 99 ? '99+' : unreadCount}</span>}
          </button>
          <span className={styles.adminIdentity}><i>{initials(adminName)}</i>{adminName}</span>
          <button type="button" className={styles.signOut} onClick={onSignOut}>Sign out</button>
        </div>
      </header>

      <div className={styles.layout}>
        <aside className={styles.sidebar}>
          <p className={styles.sideLabel}>WORKSPACE</p>
          <nav aria-label="Admin workspace">
            {NAV_ITEMS.map((item) => (
              <button
                type="button"
                key={item.id}
                className={`${styles.navItem} ${view === item.id ? styles.navActive : ''}`}
                aria-current={view === item.id ? 'page' : undefined}
                onClick={() => navigate(item.id)}
              >
                <Icon name={item.icon} size={19} />
                <span>{item.label}</span>
                {item.id === 'doctors' && applications.length > 0 && <i>{applications.length}</i>}
                {item.id === 'activity' && unreadCount > 0 && <i>{unreadCount > 99 ? '99+' : unreadCount}</i>}
              </button>
            ))}
          </nav>
          <div className={styles.sideNote}>
            <Icon name="info-pin" size={18} />
            <p>Verify professional credentials before approving new veterinarian accounts.</p>
          </div>
        </aside>

        <main className={styles.content}>
          <div className={styles.heading}>
            {canGoBack && <button type="button" className={styles.backButton} aria-label="Go back" onClick={goBack}>←</button>}
            <div>
              <p className={styles.eyebrow}>CLINIC WORKSPACE</p>
              <h1>{view === 'overview' ? `Good day, ${adminName}` : title}</h1>
              <span>{view === 'overview'
                ? 'A live overview of clinic activity, appointments, and care-team updates.'
                : view === 'activity'
                  ? 'Updates from pet owners and veterinarians across the clinic.'
                  : view === 'doctors'
                    ? 'Review and verify veterinarian account requests.'
                    : view === 'accounts'
                      ? 'Help pet owners and veterinarians who can’t sign in.'
                      : 'Review pending appointment requests and clinic scheduling.'}</span>
            </div>
            <button type="button" className={styles.refreshButton} onClick={() => void refresh()}>↻ <span>Refresh</span></button>
          </div>

          {error && <div className={styles.error} role="alert">{error}</div>}
          {message && <div className={styles.success} role="status">{message}<button type="button" onClick={() => setMessage(null)} aria-label="Dismiss message">×</button></div>}
          {loading && <p className={styles.empty} role="status">Loading the clinic workspace…</p>}

          {view === 'overview' && <>
            <section className={styles.metrics} aria-label="Clinic overview">
              <article><span>Pending appointments</span><b>{pendingAppointments}</b><small>Waiting for clinic review</small></article>
              <article><span>Doctor applications</span><b>{applications.length}</b><small>Credentials to verify</small></article>
              <article><span>Active veterinarians</span><b>{activeDoctors}</b><small>Approved clinic accounts</small></article>
              <article><span>Unread updates</span><b>{unreadCount}</b><small>Pet owner and doctor activity</small></article>
            </section>
            <section className={styles.dashboardGrid}>
              <article className={styles.panel}>
                <div className={styles.panelHeading}><div><h2>Recent clinic activity</h2><p>Updates refresh automatically while this workspace is open.</p></div><button type="button" onClick={() => navigate('activity')}>View all</button></div>
                <ActivityList events={recentEvents} onRead={(event) => void markRead(event)} saving={savingRead} emptyText="No activity recorded yet." />
              </article>
              <article className={styles.panel}>
                <div className={styles.panelHeading}><div><h2>Needs attention</h2><p>Items requiring an administrator response.</p></div></div>
                <button type="button" className={styles.attentionRow} onClick={() => navigate('appointments')}>
                  <span className={styles.attentionIcon}><Icon name="quick-calendar" size={20} /></span>
                  <span><b>Appointment requests</b><small>{pendingAppointments} pending clinic response</small></span>
                  <Icon name="chev-row" size={17} />
                </button>
                <button type="button" className={styles.attentionRow} onClick={() => navigate('doctors')}>
                  <span className={styles.attentionIcon}><Icon name="quick-file" size={20} /></span>
                  <span><b>Doctor applications</b><small>{applications.length} waiting for verification</small></span>
                  <Icon name="chev-row" size={17} />
                </button>
                {unreadCount > 0 && <button type="button" className={styles.attentionRow} onClick={() => navigate('activity')}>
                  <span className={styles.attentionIcon}><Icon name="bell" size={20} /></span>
                  <span><b>Unread activity</b><small>{unreadCount} new clinic updates</small></span>
                  <Icon name="chev-row" size={17} />
                </button>}
              </article>
            </section>
          </>}

          {view === 'appointments' && <section className={styles.panel}><div className={styles.panelHeading}><div><h2>Appointment requests</h2><p>Review new bookings and owner requests to reschedule or cancel confirmed visits.</p></div><b className={styles.pill}>{pendingAppointments} pending</b></div><StaffAppointmentQueue role="admin" onChanged={() => void refresh()} /></section>}

          {view === 'doctors' && <section className={styles.panel}>
            <div className={styles.panelHeading}><div><h2>Doctor applications</h2><p>Approve a doctor only after independently checking their identity and PRC license.</p></div><b className={styles.pill}>{applications.length} pending</b></div>
            {applications.length === 0 && !loading
              ? <p className={styles.empty}>No pending applications right now.</p>
              : <div className={styles.applicationList}>{applications.map((application) => (
                <article className={styles.application} key={application.id}>
                  <div className={styles.doctorMark}>{initials(application.fullName)}</div>
                  <div className={styles.details}>
                    <h3>{application.fullName}</h3>
                    <p>{application.specialization || 'Veterinarian'}</p>
                    <div><span>{application.email}</span><span>{application.phone || 'No phone on file'}</span><span>PRC {application.prcLicense}</span></div>
                    <small>Submitted {formatWhen(application.submittedAt)}</small>
                  </div>
                  <button type="button" className={styles.approveButton} disabled={savingId !== null} onClick={() => void approve(application.id)}>
                    {savingId === application.id ? 'Approving…' : 'Approve doctor'}
                  </button>
                </article>
              ))}</div>}
          </section>}

          {view === 'accounts' && <AccountRecovery onUpdated={() => void refresh()} />}

          {view === 'activity' && <section className={styles.panel}>
            <div className={styles.panelHeading}>
              <div><h2>Clinic activity</h2><p>Unread updates are prioritized so important activity is easier to find.</p></div>
              <button type="button" className={styles.markReadButton} disabled={savingRead || unreadCount === 0} onClick={() => void markAllRead()}>{savingRead ? 'Saving…' : 'Mark all read'}</button>
            </div>
            <div className={styles.activityTriage}>
              <div className={styles.activityPriority} role="group" aria-label="Activity priority">
                <button
                  type="button"
                  className={activityReadFilter === 'unread' ? styles.activityPriorityActive : ''}
                  aria-pressed={activityReadFilter === 'unread'}
                  onClick={() => setActivityReadFilter(activityReadFilter === 'unread' ? 'all' : 'unread')}
                >
                  Needs attention <span>{unreadCount}</span>
                </button>
                <button
                  type="button"
                  className={activityReadFilter === 'all' ? styles.activityPriorityActive : ''}
                  aria-pressed={activityReadFilter === 'all'}
                  onClick={() => setActivityReadFilter('all')}
                >
                  All activity
                </button>
              </div>
              <div className={styles.activityFilters}>
                <label>
                  <span>Role</span>
                  <select value={activityRoleFilter} onChange={(event) => {
                    const role = event.currentTarget.value;
                    if (isActivityRoleFilter(role)) setActivityRoleFilter(role);
                  }}>
                    <option value="all">All roles</option>
                    <option value="owner">Pet owners</option>
                    <option value="doctor">Veterinarians</option>
                    <option value="admin">Administrators</option>
                    <option value="system">Clinic system</option>
                  </select>
                </label>
                <label>
                  <span>Event type</span>
                  <select value={activityTypeFilter} onChange={(event) => setActivityTypeFilter(event.target.value)}>
                    <option value="">All event types</option>
                    {activityTypeOptions.map((eventType) => (
                      <option key={eventType} value={eventType}>{formatEventType(eventType)}</option>
                    ))}
                  </select>
                </label>
                {hasActivityFilters && <button
                  type="button"
                  className={styles.clearActivityFilters}
                  onClick={() => {
                    setActivityReadFilter('all');
                    setActivityRoleFilter('all');
                    setActivityTypeFilter('');
                  }}
                >
                  Clear filters
                </button>}
              </div>
              <p className={styles.activityFilterHint}>
                {activityReadFilter === 'unread'
                  ? `Showing unread activity${activityRoleFilter !== 'all' || activityTypeFilter ? ' matching the selected filters' : ''}. Filters apply to loaded items.`
                  : 'Unread entries appear before read entries. Filters apply to loaded items.'}
              </p>
            </div>
            <ActivityList
              events={visibleActivity}
              onRead={(event) => void markRead(event)}
              saving={savingRead}
              emptyText={hasActivityFilters
                ? activityReadFilter === 'unread'
                  ? hasMoreActivity ? 'No unread activity matches these filters in the loaded items.' : 'No unread activity matches these filters.'
                  : hasMoreActivity ? 'No activity matches these filters in the loaded items.' : 'No activity matches these filters.'
                : 'New clinic activity will appear here.'}
            />
            {hasMoreActivity && <div className={styles.activityPagination}>
              <span>{events.length} activity updates loaded</span>
              <button type="button" disabled={loadingMoreActivity} onClick={() => void loadMoreActivity()}>
                {loadingMoreActivity ? 'Loading…' : 'Load older activity'}
              </button>
            </div>}
            {unreadCount > 0 && <p className={styles.feedFooter}>{unreadCount} unread update{unreadCount === 1 ? '' : 's'} · refreshes every 20 seconds</p>}
          </section>}

          <p className={styles.securityNote}>Admin activity is private to authorized clinic administrators. Use patient details only for clinic operations.</p>
        </main>
      </div>
    </div>
  );
}

function ActivityList({
  events,
  onRead,
  saving,
  emptyText,
}: {
  events: ActivityNotification[];
  onRead: (event: ActivityNotification) => void;
  saving: boolean;
  emptyText: string;
}) {
  if (!events.length) return <p className={styles.empty}>{emptyText}</p>;
  return (
    <div className={styles.activityList}>
      {events.map((event) => (
        <button
          type="button"
          className={`${styles.activityItem} ${event.readAt ? '' : styles.activityUnread}`}
          key={event.id}
          aria-label={event.readAt ? `${event.title}, already read` : `Mark ${event.title} as read`}
          disabled={Boolean(event.readAt) || saving}
          onClick={() => onRead(event)}
        >
          <span className={styles.activityIcon}><Icon name={eventIcon(event.eventType)} size={22} /></span>
          <span className={styles.activityCopy}>
            <b>{event.title}</b>
            <span>{event.detail}</span>
            <small>{event.actorName} · {event.actorRole === 'doctor' ? 'Veterinarian' : event.actorRole === 'owner' ? 'Pet owner' : event.actorRole} · {formatWhen(event.createdAt)}</small>
          </span>
          {!event.readAt && <span className={styles.unreadBadge}>Unread</span>}
          <Icon name="chev-row" size={18} />
        </button>
      ))}
    </div>
  );
}
