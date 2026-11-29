export interface Opportunity { id: string; locationId: string; name: string; contactId: string; pipelineId: string; pipelineStageId: string; status: string }
export interface Pipeline { id: string; name: string; stages: { id: string; name: string; position: number }[] }

/** Fields as in POST /calendars/events/appointments (request and response). */
export interface Appointment {
  id: string;
  calendarId: string;
  contactId: string;
  startTime: string;
  endTime: string;
  title?: string;
  description?: string;
  appointmentStatus: string;
  assignedUserId?: string;
  dateUpdated?: string;
}

export interface AppointmentInput {
  calendarId: string; locationId: string; contactId: string; startTime: string; endTime?: string;
  title?: string; description?: string; assignedUserId?: string; appointmentStatus?: string;
}

export interface HighLevelClient {
  getOpportunity(id: string): Promise<Opportunity | null>;
  updateOpportunityStage(id: string, pipelineId: string, stageId: string): Promise<void>;
  listPipelines(locationId: string): Promise<Pipeline[]>;
  createAppointment(input: AppointmentInput): Promise<Appointment>;
  getAppointment(id: string): Promise<Appointment | null>;
  updateAppointmentStatus(id: string, status: string): Promise<Appointment>;
  listContactAppointments(contactId: string): Promise<Appointment[]>;
  addContactNote(contactId: string, body: string): Promise<string>;
  listContactNotes(contactId: string): Promise<{ id: string; body: string }[]>;
}

/** Written into the appointment description and the note, so a lost response can be matched back to its booking. */
export const marker = (bookingId: string) => `[booking:${bookingId}]`;
