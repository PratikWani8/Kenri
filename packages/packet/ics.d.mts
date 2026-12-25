export declare function buildDeadlineICS(event: {
  uid: string;
  summary: string;
  description: string;
  dateISO: string;
  reminderDaysBefore?: number | readonly number[];
  dtStamp?: Date | string | number;
  url?: string | null;
}): string;
