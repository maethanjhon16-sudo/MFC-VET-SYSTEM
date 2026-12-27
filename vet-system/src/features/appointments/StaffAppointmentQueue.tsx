import { useCallback, useEffect, useReducer } from 'react';
import {
  decideStaffAppointmentChangeRequest,
  decideStaffAppointment,
  getStaffAppointmentChangeRequests,
  getStaffAppointments,
  getStaffDoctors,
  type Appointment,
  type StaffAppointmentChangeRequest,
  type BookingDoctor,
} from '../auth/api';
import styles from './StaffAppointmentQueue.module.css';

type QueueState = {
  appointments: Appointment[];
  changeRequests: StaffAppointmentChangeRequest[];
  doctors: BookingDoctor[];
  loading: boolean;
  savingId: string | null;
  error: string | null;
  message: string | null;
};

type QueueAction =
  | { type: 'LOADED'; appointments: Appointment[]; changeRequests: StaffAppointmentChangeRequest[]; doctors: BookingDoctor[] }
  | { type: 'LOAD_FAILED'; message: string }
  | { type: 'SAVING'; id: string }
  | { type: 'DECIDED'; id: string; decision: 'confirm' | 'decline' }
  | { type: 'CHANGE_REQUEST_DECIDED'; id: string; decision: 'approve' | 'decline'; requestType: 'reschedule' | 'cancel' }
  | { type: 'SAVE_FAILED'; message: string }
  | { type: 'CLEAR_MESSAGE' };

function queueReducer(state: QueueState, action: QueueAction): QueueState {
  switch (action.type) {
    case 'LOADED':
      return {
        ...state,
        appointments: action.appointments,
        changeRequests: action.changeRequests,
        doctors: action.doctors,
        loading: false,
        error: null,
      };
    case 'LOAD_FAILED':
      return { ...state, loading: false, error: action.message };
    case 'SAVING':
      return { ...state, savingId: action.id, error: null, message: null };
    case 'DECIDED':
      return {
        ...state,
        appointments: state.appointments.filter((item) => item.id !== action.id),
        savingId: null,
        message: action.decision === 'confirm' ? 'Appointment confirmed and added to the schedule.' : 'Appointment request declined.',
      };
    case 'CHANGE_REQUEST_DECIDED':
      return {
        ...state,
        changeRequests: state.changeRequests.filter((request) => request.id !== action.id),
        savingId: null,
        message: action.decision === 'decline'
          ? 'Appointment change request declined.'
          : action.requestType === 'cancel'
            ? 'Appointment cancellation approved.'
            : 'Appointment rescheduled.',
      };
    case 'SAVE_FAILED':
      return { ...state, savingId: null, error: action.message };
    case 'CLEAR_MESSAGE':
      return { ...state, message: null };
    default:
      return state;
  }
}

function localDate(value: string): string {
  return new Date(value).toLocaleString('en-PH', {
    timeZone: 'Asia/Manila',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function StaffAppointmentQueue({
  role,
  onChanged,
}: {
  role: 'admin' | 'doctor';
  onChanged?: () => void;
}) {
  const [state, dispatch] = useReducer(queueReducer, {
    appointments: [],
    changeRequests: [],
    doctors: [],
    loading: true,
    savingId: null,
    error: null,
    message: null,
  });
  const isAdmin = role === 'admin';

  const load = useCallback(async () => {
    try {
      const [{ appointments }, { requests }, { doctors }] = await Promise.all([
        getStaffAppointments(),
        getStaffAppointmentChangeRequests(),
        isAdmin ? getStaffDoctors() : Promise.resolve({ doctors: [] }),
      ]);
      dispatch({ type: 'LOADED', appointments, changeRequests: requests, doctors });
    } catch (error) {
      dispatch({
        type: 'LOAD_FAILED',
        message: error instanceof Error ? error.message : 'Could not load appointment requests.',
      });
    }
  }, [isAdmin]);

  useEffect(() => {
    void load();
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible' && document.hasFocus()) void load();
    };
    const timer = window.setInterval(refreshIfVisible, 20_000);
    document.addEventListener('visibilitychange', refreshIfVisible);
    window.addEventListener('focus', refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshIfVisible);
      window.removeEventListener('focus', refreshIfVisible);
    };
  }, [load]);

  const decide = async (appointment: Appointment, decision: 'confirm' | 'decline', selectElement?: HTMLSelectElement) => {
    const doctorId = isAdmin
      ? selectElement?.value || appointment.doctorId || state.doctors[0]?.id
      : undefined;
    if (decision === 'confirm' && isAdmin && !doctorId) {
      dispatch({ type: 'SAVE_FAILED', message: 'Approve a doctor account before confirming an appointment.' });
      return;
    }

    dispatch({ type: 'SAVING', id: appointment.id });
    try {
      await decideStaffAppointment(appointment.id, decision, doctorId);
      dispatch({ type: 'DECIDED', id: appointment.id, decision });
      onChanged?.();
    } catch (error) {
      dispatch({
        type: 'SAVE_FAILED',
        message: error instanceof Error ? error.message : 'Could not update this appointment request.',
      });
    }
  };

  const decideChangeRequest = async (
    request: StaffAppointmentChangeRequest,
    decision: 'approve' | 'decline',
  ) => {
    dispatch({ type: 'SAVING', id: request.id });
    try {
      await decideStaffAppointmentChangeRequest(request.id, decision);
      dispatch({
        type: 'CHANGE_REQUEST_DECIDED',
        id: request.id,
        decision,
        requestType: request.type,
      });
      onChanged?.();
    } catch (error) {
      dispatch({
        type: 'SAVE_FAILED',
        message: error instanceof Error ? error.message : 'Could not update this appointment change request.',
      });
    }
  };
  return (
    <section className={styles.panel}>
      <header className={styles.header}>
        <div>
          <span className={styles.eyebrow}>ONLINE BOOKINGS</span>
          <h2>Appointment requests</h2>
          <p>Review requested times and confirm after checking the clinic schedule.</p>
        </div>
        <button type="button" className={styles.refresh} onClick={() => void load()}>↻ Refresh</button>
      </header>
      {state.error && <p className={styles.error} role="alert">{state.error}</p>}
      {state.message && <p className={styles.success} role="status">{state.message}<button type="button" onClick={() => dispatch({ type: 'CLEAR_MESSAGE' })}>×</button></p>}
      {state.loading
        ? <p className={styles.empty}>Loading appointment requests…</p>
        : state.appointments.length === 0 && state.changeRequests.length === 0
          ? <p className={styles.empty}>No pending appointment requests or changes.</p>
          : <>
          {state.appointments.length > 0 && <div className={styles.list}>
            {state.appointments.map((appointment) => {
              const doctorId = appointment.doctorId ?? state.doctors[0]?.id ?? '';
              return (
                <article className={styles.request} key={appointment.id}>
                  <div className={styles.petIcon}>🐾</div>
                  <div className={styles.details}>
                    <h3>{appointment.petName} · {appointment.serviceName}</h3>
                    <p>{localDate(appointment.scheduledAt)}</p>
                    <span>Owner: {appointment.ownerName} · {appointment.ownerPhone}</span>
                    {appointment.notes && <small>Visit note: {appointment.notes}</small>}
                    {appointment.doctorName && <small>Assigned veterinarian: {appointment.doctorName}</small>}
                    {isAdmin && (
                      <label className={styles.assign}>
                        Assign veterinarian
                        <select
                          defaultValue={doctorId}
                          aria-label={`Assign a veterinarian for ${appointment.petName}`}
                          disabled={state.doctors.length === 0}
                        >
                          {state.doctors.length === 0 && <option value="">No active doctors available</option>}
                          {state.doctors.map((doctor) => (
                            <option key={doctor.id} value={doctor.id}>
                              {doctor.fullName}{doctor.specialization ? ` · ${doctor.specialization}` : ''}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={styles.decline}
                      disabled={state.savingId !== null}
                      onClick={() => void decide(appointment, 'decline')}
                    >
                      Decline
                    </button>
                    <button
                      type="button"
                      className={styles.confirm}
                      disabled={state.savingId !== null || (isAdmin && state.doctors.length === 0)}
                      onClick={(event) => {
                        const select = event.currentTarget.closest('article')?.querySelector('select') ?? undefined;
                        void decide(appointment, 'confirm', select);
                      }}
                    >
                      {state.savingId === appointment.id ? 'Saving…' : 'Confirm'}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>}
          <section className={styles.changeRequests} aria-label="Appointment change requests">
            <header className={styles.changeRequestsHeading}>
              <div>
                <h3>Changes to confirmed visits</h3>
                <p>Review owner requests to reschedule or cancel.</p>
              </div>
              <b>{state.changeRequests.length} pending</b>
            </header>
            {state.changeRequests.length === 0
              ? <p className={styles.empty}>No pending appointment changes.</p>
              : <div className={styles.list}>
                {state.changeRequests.map((request) => {
                  const appointmentIsUpcoming = new Date(request.appointmentScheduledAt).getTime() > Date.now();
                  const requestedTimeIsFuture = !request.requestedScheduledAt
                    || new Date(request.requestedScheduledAt).getTime() > Date.now();
                  const canApprove = request.appointmentStatus === 'confirmed'
                    && appointmentIsUpcoming
                    && requestedTimeIsFuture;
                  return (
                    <article className={styles.request} key={request.id}>
                      <div className={styles.petIcon}>🐾</div>
                      <div className={styles.details}>
                        <h3>{request.type === 'cancel' ? 'Cancellation request' : 'Reschedule request'} · {request.petName} · {request.serviceName}</h3>
                        <p>Current visit: {localDate(request.appointmentScheduledAt)}</p>
                        {request.requestedScheduledAt && <span>Requested time: {localDate(request.requestedScheduledAt)}</span>}
                        <span>Owner: {request.ownerName}{request.ownerPhone ? ` · ${request.ownerPhone}` : ''}</span>
                        {request.reason && <small>Owner note: {request.reason}</small>}
                        {request.doctorName && <small>Assigned veterinarian: {request.doctorName}</small>}
                        {!canApprove && <small>{request.appointmentStatus !== 'confirmed'
                          ? 'This appointment is no longer confirmed; this request can only be declined.'
                          : 'This request can no longer be approved because the appointment time has passed.'}</small>}
                      </div>
                      <div className={styles.actions}>
                        <button
                          type="button"
                          className={styles.decline}
                          disabled={state.savingId !== null}
                          onClick={() => void decideChangeRequest(request, 'decline')}
                        >
                          Decline
                        </button>
                        <button
                          type="button"
                          className={styles.confirm}
                          disabled={state.savingId !== null || !canApprove}
                          onClick={() => void decideChangeRequest(request, 'approve')}
                        >
                          {state.savingId === request.id ? 'Saving…' : request.type === 'cancel' ? 'Approve cancellation' : 'Approve reschedule'}
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>}
          </section>
          </>}
    </section>
  );
}
