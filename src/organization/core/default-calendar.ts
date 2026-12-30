import type { CalendarSettings } from './settings-events.ts';

/**
 * The working calendar every tenant starts with (FR-1.2), editable later by the IT-Admin.
 * It holds no holiday and no Ramadan hours: those are suggestions to pick (FR-1.13).
 */
export const DEFAULT_CALENDAR: CalendarSettings = {
  timeZone: 'Asia/Riyadh',
  workDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
  workingHours: { start: '08:00', end: '17:00' },
};
