import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type FormEvent } from 'react';
import {
  cancelOwnerAppointment,
  createOwnerAppointment,
  createOwnerAppointmentChangeRequest,
  decideOwnerFollowUpAppointment,
  getOwnerAvailableTimes,
  getBookingDoctors,
  getOwnerAppointments,
  getOwnerPets,
  type Appointment,
  type BookingDoctor,
  type OwnerPet,
  type PendingAppointmentChangeRequest,
} from '../../auth/api';
import { SERVICES, getService } from '../data';
import styles from './AppointmentScreens.module.css';

function manilaDate(offsetDays = 0): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const dateParts = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const date = new Date(`${dateParts.year}-${dateParts.month}-${dateParts.day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
}

function manilaDateKey(value: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(value));
  const dateParts = Object.fromEntries(parts.map(({ type, value: part }) => [type, part]));
  return `${dateParts.year}-${dateParts.month}-${dateParts.day}`;
}

function addCalendarDays(value: string, days: number): string {
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function displayDate(value: string): string {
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

function displayTime(value: string): string {
  return new Date(`2000-01-01T${value.slice(0, 5)}:00+08:00`).toLocaleTimeString('en-PH', {
    timeZone: 'Asia/Manila',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function AppointmentChangeForm({
  appointment,
  type,
  onCancel,
  onSubmitted,
}: {
  appointment: Appointment;
  type: 'reschedule' | 'cancel';
  onCancel: () => void;
  onSubmitted: (request: PendingAppointmentChangeRequest) => void;
}) {
  const [date, setDate] = useState(() => manilaDateKey(appointment.scheduledAt));
  const [availableTimes, setAvailableTimes] = useState<string[]>([]);
  const [selectedTime, setSelectedTime] = useState('');
  const [reason, setReason] = useState('');
  const [loadingTimes, setLoadingTimes] = useState(type === 'reschedule');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [timesError, setTimesError] = useState<string | null>(null);

  useEffect(() => {
    if (type !== 'reschedule') return;
    if (!appointment.doctorId) {
      setAvailableTimes([]);
      setTimesError('This appointment has no assigned veterinarian, so it cannot be rescheduled online.');
      setLoadingTimes(false);
      return;
    }

    let active = true;
    setAvailableTimes([]);
    setSelectedTime('');
    setLoadingTimes(true);
    setTimesError(null);
    getOwnerAvailableTimes({
      date,
      serviceId: appointment.serviceId,
      doctorId: appointment.doctorId,
    }).then(({ times }) => {
      if (active) setAvailableTimes(times);
    }).catch((loadError: unknown) => {
      if (active) setTimesError(errorMessage(loadError, 'Could not check the veterinarian’s availability.'));
    }).finally(() => {
      if (active) setLoadingTimes(false);
    });

    return () => {
      active = false;
    };
  }, [appointment.doctorId, appointment.serviceId, date, type]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(null);
    if (type === 'reschedule' && !selectedTime) {
      setError('Choose an available appointment time.');
      return;
    }

    setSubmitting(true);
    try {
      const requestedScheduledAt = type === 'reschedule'
        ? new Date(`${date}T${selectedTime}:00+08:00`).toISOString()
        : undefined;
      const { request } = await createOwnerAppointmentChangeRequest(appointment.id, {
        type,
        ...(requestedScheduledAt ? { scheduledAt: requestedScheduledAt } : {}),
        reason,
      });
      onSubmitted(request);
    } catch (submitError) {
      setError(errorMessage(submitError, 'Could not submit this appointment change request.'));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <form className={styles.changeRequestForm} onSubmit={(event) => void submit(event)}>
      <div className={styles.changeRequestHeading}>
        <b>{type === 'reschedule' ? 'Request a new appointment time' : 'Request appointment cancellation'}</b>
        <button type="button" className={styles.showAllButton} onClick={onCancel}>Close</button>
      </div>
      {type === 'reschedule' && (
        <>
          <p className={styles.changeRequestNotice}>
            The current appointment stays confirmed while the clinic reviews your request. The new slot is not held until it is approved.
          </p>
          <div className={styles.changeRequestFields}>
            <label className={styles.field}>
              New date
              <input
                type="date"
                required
                min={manilaDate()}
                max={manilaDate(90)}
                value={date}
                onChange={(event) => setDate(event.target.value)}
              />
            </label>
            <label className={styles.field}>
              Available time
              <select
                required
                value={selectedTime}
                disabled={loadingTimes || Boolean(timesError) || availableTimes.length === 0}
                onChange={(event) => setSelectedTime(event.target.value)}
              >
                <option value="">
                  {loadingTimes ? 'Checking availability…' : availableTimes.length ? 'Choose a time' : 'No available times'}
                </option>
                {availableTimes.map((time) => <option key={time} value={time}>{displayTime(time)}</option>)}
              </select>
              {timesError && <small className={styles.error} role="alert">{timesError}</small>}
            </label>
          </div>
        </>
      )}
      <label className={styles.field}>
        Note for the clinic <span><small>Optional · 500 characters max</small></span>
        <textarea value={reason} maxLength={500} rows={3} onChange={(event) => setReason(event.target.value)} />
      </label>
      {type === 'cancel' && (
        <p className={styles.changeRequestNotice}>
          Your appointment remains confirmed unless the clinic approves this cancellation request.
        </p>
      )}
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.appointmentActions}>
        <button
          type="submit"
          className={styles.confirmRequest}
          disabled={submitting || (type === 'reschedule' && (loadingTimes || Boolean(timesError) || availableTimes.length === 0))}
        >
          {submitting ? 'Sending request…' : type === 'reschedule' ? 'Send reschedule request' : 'Send cancellation request'}
        </button>
        <button type="button" className={styles.cancelRequest} disabled={submitting} onClick={onCancel}>Keep appointment</button>
      </div>
    </form>
  );
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

interface BookingState {
  petId: string;
  serviceId: string;
  doctorId: string;
  date: string;
  time: string;
  notes: string;
  doctors: BookingDoctor[];
  pets: OwnerPet[];
  availableTimes: string[];
  loadingDoctors: boolean;
  loadingPets: boolean;
  loadingTimes: boolean;
  timesError: string | null;
  submitting: boolean;
  error: string | null;
}

type BookingAction =
  | { type: 'SET_FIELD'; field: 'petId' | 'serviceId' | 'doctorId' | 'date' | 'time' | 'notes'; value: string }
  | { type: 'DOCTORS_LOADED'; doctors: BookingDoctor[] }
  | { type: 'DOCTORS_FAILED'; message: string }
  | { type: 'PETS_LOADED'; pets: OwnerPet[] }
  | { type: 'PETS_FAILED'; message: string }
  | { type: 'TIMES_LOADING' }
  | { type: 'TIMES_LOADED'; times: string[] }
  | { type: 'TIMES_FAILED'; message: string }
  | { type: 'SUBMITTING' }
  | { type: 'FAILED'; message: string };

function bookingReducer(state: BookingState, action: BookingAction): BookingState {
  switch (action.type) {
    case 'SET_FIELD':
      return { ...state, [action.field]: action.value, error: null };
    case 'DOCTORS_LOADED':
      return { ...state, doctors: action.doctors, loadingDoctors: false, error: null };
    case 'DOCTORS_FAILED':
      return { ...state, loadingDoctors: false, error: action.message };
    case 'PETS_LOADED':
      return {
        ...state,
        pets: action.pets,
        petId: state.petId || action.pets[0]?.id || '',
        loadingPets: false,
      };
    case 'PETS_FAILED':
      return { ...state, loadingPets: false, error: action.message };
    case 'TIMES_LOADING':
      return { ...state, availableTimes: [], loadingTimes: true, timesError: null };
    case 'TIMES_LOADED':
      return {
        ...state,
        availableTimes: action.times,
        time: action.times.includes(state.time) ? state.time : action.times[0] ?? '',
        loadingTimes: false,
        timesError: null,
      };
    case 'TIMES_FAILED':
      return { ...state, availableTimes: [], loadingTimes: false, timesError: action.message };
    case 'SUBMITTING':
      return { ...state, submitting: true, error: null };
    case 'FAILED':
      return { ...state, submitting: false, error: action.message };
    default:
      return state;
  }
}

export function AppointmentBooking({
  serviceId,
  initialPetId = '',
  enabledServiceIds,
  onCancel,
  onBooked,
  onManagePets,
}: {
  serviceId: string;
  initialPetId?: string;
  enabledServiceIds: string[];
  onCancel: () => void;
  onBooked: () => void;
  onManagePets: () => void;
}) {
  const initialServiceId = enabledServiceIds.includes(serviceId) ? serviceId : enabledServiceIds[0] ?? serviceId;
  const [state, dispatch] = useReducer(bookingReducer, {
    petId: initialPetId,
    serviceId: initialServiceId,
    doctorId: '',
    date: manilaDate(1),
    time: '09:00',
    notes: '',
    doctors: [],
    pets: [],
    availableTimes: [],
    loadingDoctors: true,
    loadingPets: true,
    loadingTimes: true,
    timesError: null,
    submitting: false,
    error: null,
  });
  const slots = state.availableTimes;
  const selectedWeekday = new Date(`${state.date}T12:00:00Z`).getUTCDay();
  const selectedDoctor = state.doctors.find((doctor) => doctor.id === state.doctorId);
  const selectedDoctorDay = selectedDoctor?.availability.find((item) => item.weekday === selectedWeekday);

  const loadDoctors = useCallback(async () => {
    try {
      const { doctors } = await getBookingDoctors();
      dispatch({ type: 'DOCTORS_LOADED', doctors });
    } catch (error) {
      dispatch({ type: 'DOCTORS_FAILED', message: errorMessage(error, 'Could not load clinic veterinarians.') });
    }
  }, []);

  const loadPets = useCallback(async () => {
    try {
      const { pets } = await getOwnerPets();
      dispatch({ type: 'PETS_LOADED', pets });
    } catch (error) {
      dispatch({ type: 'PETS_FAILED', message: errorMessage(error, 'Could not load your pet profiles.') });
    }
  }, []);

  useEffect(() => {
    void loadDoctors();
    void loadPets();
  }, [loadDoctors, loadPets]);

  useEffect(() => {
    if (enabledServiceIds.length > 0 && !enabledServiceIds.includes(state.serviceId)) {
      dispatch({ type: 'SET_FIELD', field: 'serviceId', value: enabledServiceIds[0] ?? state.serviceId });
    }
  }, [enabledServiceIds, state.serviceId]);

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      dispatch({ type: 'TIMES_LOADING' });
      if (!enabledServiceIds.includes(state.serviceId)) {
        if (active) dispatch({ type: 'TIMES_FAILED', message: 'This clinic service is currently unavailable for booking.' });
        return;
      }
      try {
        const { times } = await getOwnerAvailableTimes({
          date: state.date,
          serviceId: state.serviceId,
          ...(state.doctorId ? { doctorId: state.doctorId } : {}),
        });
        if (active) dispatch({ type: 'TIMES_LOADED', times });
      } catch (error) {
        if (active) dispatch({ type: 'TIMES_FAILED', message: errorMessage(error, 'Could not check appointment availability.') });
      }
    };
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible' && document.hasFocus()) void refresh();
    };
    void refresh();
    const timer = window.setInterval(refreshIfVisible, 30_000);
    document.addEventListener('visibilitychange', refreshIfVisible);
    window.addEventListener('focus', refreshIfVisible);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshIfVisible);
      window.removeEventListener('focus', refreshIfVisible);
    };
  }, [enabledServiceIds, state.date, state.doctorId, state.serviceId]);

  useEffect(() => {
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible' && document.hasFocus()) void loadDoctors();
    };
    const timer = window.setInterval(refreshIfVisible, 30_000);
    document.addEventListener('visibilitychange', refreshIfVisible);
    window.addEventListener('focus', refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshIfVisible);
      window.removeEventListener('focus', refreshIfVisible);
    };
  }, [loadDoctors]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const petId = data.get('petId');
    const selectedService = data.get('serviceId');
    const selectedDoctor = data.get('doctorId');
    const date = data.get('date');
    const time = data.get('time');
    const notes = data.get('notes');
    if (
      typeof petId !== 'string'
      || typeof selectedService !== 'string'
      || typeof selectedDoctor !== 'string'
      || typeof date !== 'string'
      || typeof time !== 'string'
      || typeof notes !== 'string'
    ) {
      dispatch({ type: 'FAILED', message: 'Complete all required booking details.' });
      return;
    }

    dispatch({ type: 'SUBMITTING' });
    try {
      await createOwnerAppointment({
        petId,
        serviceId: selectedService,
        doctorId: selectedDoctor || null,
        scheduledAt: new Date(`${date}T${time}:00+08:00`).toISOString(),
        notes,
      });
      onBooked();
    } catch (error) {
      dispatch({ type: 'FAILED', message: errorMessage(error, 'Could not submit the appointment request.') });
    }
  };

  const selectedService = getService(state.serviceId);
  const maxDate = manilaDate(90);

  if (state.loadingPets) {
    return <p className={styles.empty} aria-live="polite">Loading your pet profiles…</p>;
  }

  if (state.pets.length === 0) {
    return (
      <div className={styles.page}>
        <header className={styles.heading}>
          <div><span className={styles.eyebrow}>APPOINTMENTS</span><h1>Book an appointment</h1></div>
          <button type="button" className={styles.secondaryButton} onClick={onCancel}>My appointments</button>
        </header>
        <section className={`${styles.card} ${styles.emptyCard}`}>
          <h2>Add a pet profile first</h2>
          <p>Appointments are linked to your pet’s saved profile so the veterinarian can see the right patient.</p>
          <button type="button" className={styles.primaryButton} onClick={onManagePets}>Go to My Pets</button>
          {state.error && <p className={styles.error} role="alert">{state.error}</p>}
        </section>
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <header className={styles.heading}>
        <div>
          <span className={styles.eyebrow}>APPOINTMENTS</span>
          <h1>Book an appointment</h1>
          <p>Choose your pet’s service and preferred visit time.</p>
        </div>
        <button type="button" className={styles.secondaryButton} onClick={onCancel}>My appointments</button>
      </header>

      <form className={styles.bookingLayout} onSubmit={submit}>
        <section className={styles.card}>
          <div className={styles.sectionHeading}><span>1</span><div><h2>Visit details</h2><p>Tell us which pet needs care.</p></div></div>
          <div className={styles.fields}>
            <label className={styles.field}>
              <span>Pet</span>
              <select
                name="petId"
                required
                value={state.petId}
                onChange={(event) => dispatch({ type: 'SET_FIELD', field: 'petId', value: event.target.value })}
              >
                {state.pets.map((pet) => (
                  <option key={pet.id} value={pet.id}>
                    {pet.name} · {pet.species}{pet.breed ? `, ${pet.breed}` : ''}
                  </option>
                ))}
              </select>
              <small>Need to add another pet? Add a profile from the home page.</small>
            </label>
            <label className={styles.field}>
              <span>Service</span>
              <select
                name="serviceId"
                required
                value={state.serviceId}
                onChange={(event) => dispatch({ type: 'SET_FIELD', field: 'serviceId', value: event.target.value })}
                disabled={enabledServiceIds.length === 0}
              >
                {enabledServiceIds.length === 0
                  ? <option value={state.serviceId}>No appointment services currently available</option>
                  : SERVICES.filter((item) => enabledServiceIds.includes(item.id))
                    .map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            <label className={styles.field}>
              <span>Preferred veterinarian</span>
              <select
                name="doctorId"
                value={state.doctorId}
                onChange={(event) => dispatch({ type: 'SET_FIELD', field: 'doctorId', value: event.target.value })}
                disabled={state.loadingDoctors}
              >
                <option value="">Any available veterinarian</option>
                {state.doctors.map((doctor) => (
                  <option key={doctor.id} value={doctor.id}>
                    {doctor.fullName}{doctor.specialization ? ` · ${doctor.specialization}` : ''}
                  </option>
                ))}
              </select>
              <small>Only approved, active clinic doctors are listed.</small>
              {selectedDoctor && (
                <small>
                  {selectedDoctorDay?.isAvailable
                    ? `${selectedDoctor.fullName} is scheduled ${displayTime(selectedDoctorDay.startsAt)}–${displayTime(selectedDoctorDay.endsAt)} on this date.`
                    : `${selectedDoctor.fullName} is not scheduled on this date.`}
                </small>
              )}
            </label>
            <div className={styles.fieldRow}>
              <label className={styles.field}>
                <span>Preferred date</span>
                <input
                  type="date"
                  name="date"
                  required
                  min={manilaDate()}
                  max={maxDate}
                  value={state.date}
                  onChange={(event) => dispatch({ type: 'SET_FIELD', field: 'date', value: event.target.value })}
                />
              </label>
              <label className={styles.field}>
                <span>Preferred time</span>
                <select
                  name="time"
                  required
                  value={state.time}
                  onChange={(event) => dispatch({ type: 'SET_FIELD', field: 'time', value: event.target.value })}
                  disabled={state.loadingTimes || slots.length === 0}
                >
                  {state.loadingTimes && <option value="">Checking availability…</option>}
                  {!state.loadingTimes && slots.length === 0 && <option value="">No available times for this date</option>}
                  {slots.map((time) => (
                    <option key={time} value={time}>
                      {new Date(`2000-01-01T${time}:00+08:00`).toLocaleTimeString('en-PH', {
                        timeZone: 'Asia/Manila',
                        hour: 'numeric',
                        minute: '2-digit',
                      })}
                    </option>
                  ))}
                </select>
                {state.timesError && <small className={styles.error} role="alert">{state.timesError}</small>}
                {!state.loadingTimes && !state.timesError && slots.length === 0 && (
                  <small>No appointment times are available. Choose another date or veterinarian.</small>
                )}
                <small>Appointment times use Philippine local time (UTC+8).</small>
              </label>
            </div>
            <label className={styles.field}>
              <span>Reason for visit <small>Optional</small></span>
              <textarea name="notes" maxLength={500} rows={4} placeholder="Share symptoms or anything the vet should know." />
            </label>
          </div>
        </section>

        <aside className={`${styles.card} ${styles.summary}`}>
          <span className={styles.summaryIcon}>{selectedService.emoji}</span>
          <h2>{selectedService.name}</h2>
          <p>{selectedService.blurb}</p>
          <div className={styles.summaryLine}><span>Starting price</span><b>₱{selectedService.price.toLocaleString('en-PH')}</b></div>
          <div className={styles.summaryLine}><span>Visit duration</span><b>{selectedService.duration}</b></div>
          <div className={styles.clinicNote}>
            <b>Request, not confirmed yet</b>
            <span>The clinic will review your preferred time and confirm the appointment.</span>
          </div>
          {state.error && <p className={styles.error} role="alert">{state.error}</p>}
          {state.loadingDoctors && <p className={styles.helper} aria-live="polite">Loading clinic veterinarians…</p>}
          {state.loadingTimes && <p className={styles.helper} aria-live="polite">Checking appointment availability…</p>}
          <button type="submit" className={styles.primaryButton} disabled={state.submitting || state.loadingDoctors || state.loadingTimes || slots.length === 0 || !enabledServiceIds.includes(state.serviceId)}>
            {state.submitting ? 'Sending request…' : 'Request appointment'}
          </button>
          <button type="button" className={styles.cancelButton} onClick={onCancel}>Cancel</button>
        </aside>
      </form>
    </div>
  );
}

interface AppointmentListState {
  appointments: Appointment[];
  loading: boolean;
  cancellingId: string | null;
  error: string | null;
  message: string | null;
}

type AppointmentListAction =
  | { type: 'LOADED'; appointments: Appointment[] }
  | { type: 'LOAD_FAILED'; message: string }
  | { type: 'CANCELLING'; id: string }
  | { type: 'CANCELLED'; id: string }
  | { type: 'CANCEL_FAILED'; message: string }
  | { type: 'CHANGE_REQUESTED'; id: string; request: PendingAppointmentChangeRequest }
  | { type: 'DECIDING'; id: string }
  | { type: 'DECIDED'; id: string; status: 'confirmed' | 'declined' };

function appointmentListReducer(state: AppointmentListState, action: AppointmentListAction): AppointmentListState {
  switch (action.type) {
    case 'LOADED':
      return { ...state, appointments: action.appointments, loading: false, error: null };
    case 'LOAD_FAILED':
      return { ...state, loading: false, error: action.message };
    case 'CANCELLING':
      return { ...state, cancellingId: action.id, error: null, message: null };
    case 'CANCELLED':
      return {
        ...state,
        appointments: state.appointments.map((item) => item.id === action.id ? { ...item, status: 'cancelled' } : item),
        cancellingId: null,
        message: 'Appointment request cancelled.',
      };
    case 'CANCEL_FAILED':
      return { ...state, cancellingId: null, error: action.message };
    case 'CHANGE_REQUESTED':
      return {
        ...state,
        appointments: state.appointments.map((item) =>
          item.id === action.id ? { ...item, pendingChangeRequest: action.request } : item,
        ),
        message: action.request.type === 'cancel'
          ? 'Cancellation request sent. Your appointment remains confirmed until the clinic reviews it.'
          : 'Reschedule request sent. The new time is not held until the clinic approves it.',
      };
    case 'DECIDING':
      return { ...state, cancellingId: action.id, error: null, message: null };
    case 'DECIDED':
      return {
        ...state,
        appointments: state.appointments.map((item) => item.id === action.id ? { ...item, status: action.status } : item),
        cancellingId: null,
        message: action.status === 'confirmed' ? 'Revisit appointment confirmed.' : 'Revisit request declined.',
      };
    default:
      return state;
  }
}

const STATUS_LABEL: Record<Appointment['status'], string> = {
  pending: 'Awaiting confirmation',
  confirmed: 'Confirmed',
  completed: 'Completed',
  declined: 'Declined',
  cancelled: 'Cancelled',
};

export function OwnerAppointments({ onBook, onCancel }: { onBook: () => void; onCancel: () => void }) {
  const [state, dispatch] = useReducer(appointmentListReducer, {
    appointments: [],
    loading: true,
    cancellingId: null,
    error: null,
    message: null,
  });
  const [weekOffset, setWeekOffset] = useState(0);
  const [selectedDate, setSelectedDate] = useState(() => manilaDate());
  const [showAllAppointments, setShowAllAppointments] = useState(false);
  const [activeChange, setActiveChange] = useState<{ appointmentId: string; type: 'reschedule' | 'cancel' } | null>(null);
  const dateSelectionTouched = useRef(false);
  const today = manilaDate();
  const weekStart = useMemo(() => {
    const weekday = new Date(`${today}T12:00:00Z`).getUTCDay();
    return addCalendarDays(today, -((weekday + 6) % 7) + weekOffset * 7);
  }, [today, weekOffset]);
  const weekDates = useMemo(
    () => Array.from({ length: 7 }, (_, index) => addCalendarDays(weekStart, index)),
    [weekStart],
  );
  const scheduledByDate = useMemo(() => {
    const byDate = new Map<string, Appointment[]>();
    for (const appointment of state.appointments) {
      if (appointment.status === 'cancelled' || appointment.status === 'declined') continue;
      const date = manilaDateKey(appointment.scheduledAt);
      byDate.set(date, [...(byDate.get(date) ?? []), appointment]);
    }
    return byDate;
  }, [state.appointments]);
  const visibleAppointments = showAllAppointments
    ? state.appointments
    : state.appointments.filter((appointment) => manilaDateKey(appointment.scheduledAt) === selectedDate);

  const load = useCallback(async () => {
    try {
      const { appointments } = await getOwnerAppointments();
      dispatch({ type: 'LOADED', appointments });
    } catch (error) {
      dispatch({ type: 'LOAD_FAILED', message: errorMessage(error, 'Could not load your appointments.') });
    }
  }, []);

  useEffect(() => {
    if (dateSelectionTouched.current || state.loading || state.error) return;
    const nextAppointment = state.appointments
      .filter((appointment) =>
        (appointment.status === 'pending' || appointment.status === 'confirmed')
        && new Date(appointment.scheduledAt).getTime() >= Date.now(),
      )
      .sort((left, right) => new Date(left.scheduledAt).getTime() - new Date(right.scheduledAt).getTime())[0];
    if (!nextAppointment) return;

    const nextDate = manilaDateKey(nextAppointment.scheduledAt);
    const daysFromToday = Math.round(
      (new Date(`${nextDate}T12:00:00Z`).getTime() - new Date(`${today}T12:00:00Z`).getTime()) / 86_400_000,
    );
    const todayWeekday = new Date(`${today}T12:00:00Z`).getUTCDay();
    setWeekOffset(Math.floor(((todayWeekday + 6) % 7 + daysFromToday) / 7));
    setSelectedDate(nextDate);
  }, [state.appointments, state.error, state.loading, today]);

  useEffect(() => {
    void load();
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible' && document.hasFocus()) void load();
    };
    const timer = window.setInterval(refreshIfVisible, 30_000);
    document.addEventListener('visibilitychange', refreshIfVisible);
    window.addEventListener('focus', refreshIfVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshIfVisible);
      window.removeEventListener('focus', refreshIfVisible);
    };
  }, [load]);

  const cancel = async (id: string) => {
    dispatch({ type: 'CANCELLING', id });
    try {
      await cancelOwnerAppointment(id);
      dispatch({ type: 'CANCELLED', id });
    } catch (error) {
      dispatch({ type: 'CANCEL_FAILED', message: errorMessage(error, 'Could not cancel this appointment.') });
    }
  };

  const decide = async (id: string, decision: 'confirm' | 'decline') => {
    dispatch({ type: 'DECIDING', id });
    try {
      await decideOwnerFollowUpAppointment(id, decision);
      dispatch({ type: 'DECIDED', id, status: decision === 'confirm' ? 'confirmed' : 'declined' });
    } catch (error) {
      dispatch({ type: 'CANCEL_FAILED', message: errorMessage(error, 'Could not update this revisit request.') });
    }
  };

  return (
    <div className={styles.page}>
      <header className={styles.heading}>
        <div>
          <span className={styles.eyebrow}>YOUR VISITS</span>
          <h1>My appointments</h1>
          <p>Review visit requests. Revisit suggestions from your veterinarian can be confirmed or declined here.</p>
        </div>
        <div className={styles.headingActions}>
          <button type="button" className={styles.secondaryButton} onClick={() => void load()}>Refresh</button>
          <button type="button" className={styles.primaryButton} onClick={onBook}>＋&nbsp; Book appointment</button>
        </div>
      </header>
      <section className={styles.weekCalendar} aria-label="Weekly appointment calendar">
        <div className={styles.weekCalendarHeader}>
          <div>
            <span className={styles.eyebrow}>WEEKLY SCHEDULE</span>
            <b>{new Date(`${weekStart}T12:00:00Z`).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric' })} – {new Date(`${weekDates[6]}T12:00:00Z`).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', year: 'numeric' })}</b>
          </div>
          <div className={styles.weekControls}>
            <button type="button" aria-label="Previous week" onClick={() => {
              const nextOffset = weekOffset - 1;
              dateSelectionTouched.current = true;
              setWeekOffset(nextOffset);
              setSelectedDate(addCalendarDays(weekStart, -7));
              setShowAllAppointments(false);
            }}>‹</button>
            <button type="button" onClick={() => {
              dateSelectionTouched.current = true;
              setWeekOffset(0);
              setSelectedDate(today);
              setShowAllAppointments(false);
            }}>Today</button>
            <button type="button" aria-label="Next week" onClick={() => {
              dateSelectionTouched.current = true;
              setWeekOffset(weekOffset + 1);
              setSelectedDate(addCalendarDays(weekStart, 7));
              setShowAllAppointments(false);
            }}>›</button>
          </div>
        </div>
        <div className={styles.weekDays}>
          {weekDates.map((date) => {
            const dayAppointments = scheduledByDate.get(date) ?? [];
            return (
              <button
                type="button"
                key={date}
                className={`${styles.weekDay} ${selectedDate === date ? styles.weekDaySelected : ''}`}
                aria-label={`${new Date(`${date}T12:00:00Z`).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', weekday: 'long', month: 'long', day: 'numeric' })}, ${dayAppointments.length} scheduled visits`}
                aria-pressed={selectedDate === date}
                onClick={() => {
                  dateSelectionTouched.current = true;
                  setSelectedDate(date);
                  setShowAllAppointments(false);
                }}
              >
                <span>{new Date(`${date}T12:00:00Z`).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', weekday: 'short' })}</span>
                <b>{date.slice(-2)}</b>
                <span className={styles.weekDayPets}>
                  {dayAppointments.length === 0
                    ? <i>No visits</i>
                    : <>
                      {dayAppointments.slice(0, 2).map((appointment) => <small key={appointment.id}>{appointment.petName}</small>)}
                      {dayAppointments.length > 2 && <small>+{dayAppointments.length - 2} more</small>}
                    </>}
                </span>
              </button>
            );
          })}
        </div>
      </section>
      {state.error && <p className={styles.error} role="alert">{state.error}</p>}
      {state.message && <p className={styles.success} role="status">{state.message}</p>}
      <div className={styles.listHeading}>
        <h2>{showAllAppointments ? 'All appointments' : `Appointments for ${new Date(`${selectedDate}T12:00:00Z`).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', weekday: 'long', month: 'short', day: 'numeric' })}`}</h2>
        <button type="button" className={styles.showAllButton} onClick={() => setShowAllAppointments((current) => !current)}>
          {showAllAppointments ? 'Show selected day' : 'Show all appointments'}
        </button>
      </div>
      <section className={styles.list}>
        {state.loading
          ? <p className={styles.empty}>Loading your appointments…</p>
          : state.appointments.length === 0
            ? <div className={`${styles.card} ${styles.emptyCard}`}><h2>No appointments yet</h2><p>Your submitted requests and confirmed visits will appear here.</p><button type="button" className={styles.primaryButton} onClick={onBook}>Book your first visit</button></div>
            : visibleAppointments.length === 0
              ? <div className={`${styles.card} ${styles.emptyCard}`}><h2>No visits scheduled for this day</h2><p>Choose another day in the calendar or review all appointment requests.</p><button type="button" className={styles.secondaryButton} onClick={() => setShowAllAppointments(true)}>Show all appointments</button></div>
              : visibleAppointments.map((appointment) => {
                const canRequestChange = appointment.status === 'confirmed'
                  && new Date(appointment.scheduledAt).getTime() > Date.now();
                const isEditingChange = activeChange?.appointmentId === appointment.id;
                const pendingChange = appointment.pendingChangeRequest;
                return (
                  <article className={`${styles.card} ${styles.appointment}`} key={appointment.id}>
                    <div className={styles.dateMark}>
                      <span>{new Date(appointment.scheduledAt).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', month: 'short' }).toUpperCase()}</span>
                      <b>{new Date(appointment.scheduledAt).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', day: 'numeric' })}</b>
                    </div>
                    <div className={styles.appointmentInfo}>
                      <h2>{appointment.petName} · {appointment.serviceName}</h2>
                      <p>{displayDate(appointment.scheduledAt)}</p>
                      <span>{appointment.doctorName ? `Dr. ${appointment.doctorName.replace(/^Dr\.?\s*/i, '')}` : 'Any available veterinarian'}</span>
                      {appointment.notes && <small>{appointment.notes}</small>}
                    </div>
                    <span className={`${styles.status} ${styles[appointment.status]}`}>{appointment.status === 'pending' && appointment.requestSource === 'doctor_follow_up' ? 'Awaiting your confirmation' : STATUS_LABEL[appointment.status]}</span>
                    {appointment.status === 'pending' && (
                      appointment.requestSource === 'doctor_follow_up'
                        ? <div className={styles.appointmentActions}>
                          <button type="button" className={styles.confirmRequest} disabled={state.cancellingId !== null} onClick={() => void decide(appointment.id, 'confirm')}>
                            {state.cancellingId === appointment.id ? 'Saving…' : 'Confirm revisit'}
                          </button>
                          <button type="button" className={styles.cancelRequest} disabled={state.cancellingId !== null} onClick={() => void decide(appointment.id, 'decline')}>Decline</button>
                        </div>
                        : <button
                          type="button"
                          className={styles.cancelRequest}
                          disabled={state.cancellingId !== null}
                          onClick={() => void cancel(appointment.id)}
                        >
                          {state.cancellingId === appointment.id ? 'Cancelling…' : 'Cancel request'}
                        </button>
                    )}
                    {pendingChange && (
                      <p className={styles.pendingChangeNotice} role="status">
                        {appointment.status !== 'confirmed' || !canRequestChange
                          ? 'This appointment change is still awaiting review, but the visit may no longer be eligible for approval. Contact the clinic for help.'
                          : pendingChange.type === 'cancel'
                          ? 'Cancellation request pending. Your appointment remains confirmed until the clinic approves it.'
                          : `Reschedule request pending for ${displayDate(pendingChange.requestedScheduledAt ?? appointment.scheduledAt)}. Your current time remains confirmed until approval.`}
                      </p>
                    )}
                    {canRequestChange && !pendingChange && !isEditingChange && (
                      <div className={styles.appointmentActions}>
                        {appointment.doctorId && <button
                          type="button"
                          className={styles.confirmRequest}
                          onClick={() => setActiveChange({ appointmentId: appointment.id, type: 'reschedule' })}
                        >
                          Request reschedule
                        </button>}
                        <button
                          type="button"
                          className={styles.cancelRequest}
                          onClick={() => setActiveChange({ appointmentId: appointment.id, type: 'cancel' })}
                        >
                          Request cancellation
                        </button>
                      </div>
                    )}
                    {canRequestChange && !pendingChange && isEditingChange && activeChange && (
                      <AppointmentChangeForm
                        appointment={appointment}
                        type={activeChange.type}
                        onCancel={() => setActiveChange(null)}
                        onSubmitted={(request) => {
                          dispatch({ type: 'CHANGE_REQUESTED', id: appointment.id, request });
                          setActiveChange(null);
                        }}
                      />
                    )}
                  </article>
                );
              })}
      </section>
      <button type="button" className={styles.backButton} onClick={onCancel}>←&nbsp; Back to home</button>
    </div>
  );
}
