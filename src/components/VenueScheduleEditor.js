import React from 'react';
import copyIcon from '../assets/venue-setup/copy.svg';

// The earlier venue schedule editor used Sunday = 0 and one entry per day.
const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const orderedDays = [1, 2, 3, 4, 5, 6, 0];

export const defaultSchedule = days.map((_, day_of_week) => ({
  day_of_week,
  start_time: '09:00',
  end_time: '17:00',
  is_active: day_of_week > 0 && day_of_week < 6,
}));

function toMinutes(time) {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

function ScheduleBar({ start, end }) {
  const from = toMinutes(start) / 14.4;
  const until = toMinutes(end) / 14.4;
  const segments = until < from ? [[0, until], [from, 100]] : [[from, until]];

  return (
    <span className="vs-hours-track" aria-hidden="true">
      {segments.map(([left, right]) => (
        <span key={left} style={{ left: left + '%', width: (right - left) + '%' }} />
      ))}
    </span>
  );
}

export default function VenueScheduleEditor({ schedule, onChange, error }) {
  function changeDay(day, field, value) {
    onChange(schedule.map((entry, index) => index === day ? { ...entry, [field]: value } : entry));
  }

  function copyHours({ start_time, end_time }) {
    onChange(schedule.map((entry) => entry.is_active ? { ...entry, start_time, end_time } : entry));
  }

  return (
    <fieldset className="vs-schedule" aria-describedby={error ? 'setup-error' : 'vs-hours-help'}>
      <legend className="vs-visually-hidden">Weekly hours</legend>
      <div className="vs-hours-scale" aria-hidden="true"><span>00:00</span><span>12:00</span><span>24:00</span></div>
      {orderedDays.map((day) => {
        const entry = schedule[day];
        return (
          <div className="vs-schedule-row" key={day}>
            <label className="vs-day">
              <input type="checkbox" className="vs-switch" checked={entry.is_active}
                aria-label={days[day] + ' open'}
                onChange={(event) => changeDay(day, 'is_active', event.target.checked)} />
              <span>{days[day].slice(0, 3)}</span>
            </label>
            {entry.is_active ? (
              <>
                <div className="vs-time-range">
                  <input type="time" aria-label={days[day] + ' opening time'} value={entry.start_time}
                    onChange={(event) => changeDay(day, 'start_time', event.target.value)} />
                  <span>to</span>
                  <input type="time" aria-label={days[day] + ' closing time'} value={entry.end_time}
                    onChange={(event) => changeDay(day, 'end_time', event.target.value)} />
                </div>
                <ScheduleBar start={entry.start_time} end={entry.end_time} />
                <button type="button" className="vs-icon-button vs-copy-hours"
                  aria-label={'Copy ' + days[day] + ' hours to all open days'}
                  title={'Copy ' + days[day] + ' hours to all open days'}
                  onClick={() => copyHours(entry)}>
                  <img src={copyIcon} alt="" />
                </button>
              </>
            ) : (
              <>
                <span className="vs-muted">Closed</span>
                <span className="vs-hours-track" aria-hidden="true" />
              </>
            )}
          </div>
        );
      })}
      <p id="vs-hours-help" className="vs-note">A closing time earlier than the opening time falls on the next day.</p>
    </fieldset>
  );
}
