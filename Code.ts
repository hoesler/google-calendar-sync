enum EventType {
  Default = "default",
  OutOfOffice = "outOfOffice",
  Birthday = 'birthday',
  FocusTime = 'focusTime',
  FromGmail = 'fromGmail',
  WorkingLocation = 'workingLocation'
}

enum EventVisibillity {
  Default = "default",
  Public = "public",
  Private = 'private'
}

enum ResponseStatus {
  NeedsAction = "needsAction",
  Declined = "declined",
  Tentative = 'tentative',
  Accepted = 'accepted'
}

interface CalendarSyncConfig {
  colorId?: string
  titlePrefix?: string
  summary?: string
  copyDescription?: boolean
  visibility?: EventVisibillity
}

/**
 * https://developers.google.com/calendar/api/v3/reference/events/list
 */
interface EventsListOptions {
  maxResults?: number
  syncToken?: string
  timeMin?: string
  pageToken?: string
}

/**
 * Helper function to get a new Date object relative to the current date.
 * @param {number} daysOffset The number of days in the future for the new date.
 * @param {number} hour The hour of the day for the new date, in the time zone
 *     of the script.
 * @return {Date} The new date.
 */
function getRelativeDate(daysOffset: number, hour: number): Date {
  const date = new Date();
  date.setDate(date.getDate() + daysOffset);
  date.setHours(hour);
  date.setMinutes(0);
  date.setSeconds(0);
  date.setMilliseconds(0);
  return date;
}

function formatEventDate(date: GoogleAppsScript.Calendar.Schema.EventDateTime): string {
  let timeZone = date.timeZone
  if (!timeZone || timeZone.includes('+')) {
    timeZone = Calendar.Settings.get('timezone').value
  }

  const locale = Calendar.Settings.get('locale').value

  if (date.date) {
    // All-day event.
    return new Date(date.date).toLocaleString(locale, {timeZone: timeZone});
  } else {
    return new Date(date.dateTime).toLocaleString(locale, {timeZone: timeZone});
  }
}

/**
 * Handles one event. Returns false if handling failed and the event should be
 * fetched again on the next sync.
 */
type EventCallback = (calendarId: string, event: GoogleAppsScript.Calendar.Schema.Event) => boolean;

function fetchEvents(calendarId: string, callback: EventCallback, fullSync=false) {
  const properties = PropertiesService.getUserProperties();
  const syncTokenKey = 'syncToken/' + calendarId;

  const options: EventsListOptions = {
    maxResults: 100
  };
  const syncToken = properties.getProperty(syncTokenKey);
  if (syncToken && !fullSync) {
    options.syncToken = syncToken;
  } else {
    // Sync events up to thirty days in the past.
    options.timeMin = getRelativeDate(-30, 0).toISOString();
  }

  // Retrieve events one page at a time.
  let pageToken: string;
  let response: GoogleAppsScript.Calendar.Schema.Events;
  let failures = 0;

  do {
    try {
      options.pageToken = pageToken;
      response = Calendar.Events.list(calendarId, options);
    } catch (e) {
      // Check to see if the sync token was invalidated by the server;
      // if so, perform a full sync instead.
      if (e.message.endsWith('Sync token is no longer valid, a full sync is required.')) {
        properties.deleteProperty(syncTokenKey);
        fetchEvents(calendarId, callback, true);
        return;
      } else {
        throw new Error("Error while listing events", { cause: e });
      }
    }
    
    response.items
      .filter(event => event['eventType'] === EventType.Default)
      .forEach(event => {
        if (!callback(calendarId, event)) {
          failures++;
        }
      });

    pageToken = response.nextPageToken;

  } while (pageToken);

  if (failures > 0) {
    // Keep the previous sync token so the failed changes are fetched again on the next run.
    Logger.log('%s event(s) failed to sync for %s. Not advancing the sync token.', failures, calendarId);
    return;
  }

  properties.setProperty(syncTokenKey, response.nextSyncToken);
}

function isSequenceError(e: Error): boolean {
  return /sequence/i.test(e.message);
}

/**
 * Returns the highest sequence of any event in the calendar with the given iCalUID,
 * including deleted ones, or undefined if there is none.
 */
function findMaxSequence(calendarId: string, iCalUID: string): number | undefined {
  const existing = Calendar.Events.list(calendarId, { iCalUID: iCalUID, showDeleted: true }).items || [];
  if (existing.length === 0) {
    return undefined;
  }
  return Math.max(...existing.map(e => e.sequence ?? 0));
}

function copyEvent(event: GoogleAppsScript.Calendar.Schema.Event, calendarId: string): GoogleAppsScript.Calendar.Schema.Event {
  const calendarSyncConfig: CalendarSyncConfig = appConfig[calendarId]

  let summary = event.summary
  if (calendarSyncConfig.summary) {
    summary = calendarSyncConfig.summary
  } else if (calendarSyncConfig.titlePrefix === undefined) {
    summary = '[' + calendarId + '] ' + event.summary;
  } else if (calendarSyncConfig.titlePrefix !== null) {
    summary = calendarSyncConfig.titlePrefix + ' ' + event.summary;
  }

  const eventCopy: GoogleAppsScript.Calendar.Schema.Event = {
    id: event.id,
    iCalUID: event.iCalUID,
    reminders: {
      useDefault: false,
      overrides: []
    },
    colorId: calendarSyncConfig.colorId,
    summary: summary,
    start: event.start,
    end: event.end,
    recurrence: event.recurrence,
    recurringEventId: event.recurringEventId,
    originalStartTime: event.originalStartTime,
    source: {
      title: '[' + calendarId + '] ' + event.summary,
      url: event.htmlLink
    },
    sequence: event.sequence,
    visibility: calendarSyncConfig.visibility
  }

  if (calendarSyncConfig.copyDescription) {
    eventCopy.description = event.description
  }

  eventCopy['eventType'] = event['eventType']

  return eventCopy
}

function syncEvent(calendarId: string, event: GoogleAppsScript.Calendar.Schema.Event): boolean {
  const primaryCalId = 'primary';
  let primaryCopy: GoogleAppsScript.Calendar.Schema.Event | null | undefined;
  
  try {
    primaryCopy = Calendar.Events.get(primaryCalId, event.id);
  } catch(e) {
    if (e.message.endsWith('Not Found')) {
      primaryCopy = null;
    } else {
      throw new Error(e.message);
    }
  }

  const isTransparent = event.transparency === 'transparent' // The event does not block time on the calendar. 
  const isCancelled = event.status === 'cancelled'
  const isInvitation = event.organizer && event.organizer.email != calendarId
  let isAccepted = false
  if (isInvitation) {
    if (event.attendees) {
      const matching = event.attendees.filter(function(attendee) {
        return attendee.self;
      });
      isAccepted = matching.length > 0 && matching[0].responseStatus === ResponseStatus.Accepted;
    }
  }

  if (isCancelled || isInvitation && !isAccepted || isTransparent) {
    if (primaryCopy && primaryCopy.status !== 'cancelled') {
      Logger.log('Deleting primary copy for: [%s] %s', event.start ? formatEventDate(event.start) : 'undefined', event.summary);
      try {
        Calendar.Events.remove(primaryCalId, primaryCopy.id);
      } catch (e) {
        Logger.log('Error attempting to remove event: %s.', e.toString());
        return false;
      }
    }
  }
  else {
    if (primaryCopy) {
      Logger.log('Updating primary copy for: [%s] %s', event.start ? formatEventDate(event.start) : 'undefined', event.summary);
      
      if (primaryCopy.locked) {
        Logger.log('Error: Cannot update a locked event');
        return true; // Permanent condition, retrying would not help.
      }

      const eventCopy = copyEvent(event, calendarId);

      // The primary copy's sequence can be ahead of the source (e.g. after it was edited there).
      // Updates with a lower sequence are rejected, so never send one below the primary copy's.
      eventCopy.sequence = Math.max(eventCopy.sequence ?? 0, primaryCopy.sequence ?? 0);

      try {
        Calendar.Events.update(eventCopy, primaryCalId, primaryCopy.id);
      } catch (e) {
        Logger.log('Error attempting to update event: %s.', e.toString());
        return false;
      }

    } else {
      const eventCopy = copyEvent(event, calendarId);
      Logger.log('Importing primary copy for: [%s] %s', event.start ? formatEventDate(event.start) : 'undefined', event.summary);
      try {
        Calendar.Events.import(eventCopy, primaryCalId);
      } catch (e) {
        if (!isSequenceError(e)) {
          Logger.log('Error attempting to import event: %s.', e.toString());
          return false;
        }
        // The primary calendar already knows this iCalUID with a higher sequence
        // (e.g. a deleted copy). Retry with the highest known sequence.
        try {
          const maxSequence = findMaxSequence(primaryCalId, eventCopy.iCalUID);
          if (maxSequence === undefined) {
            throw e;
          }
          eventCopy.sequence = Math.max(eventCopy.sequence ?? 0, maxSequence);
          Logger.log('Retrying import with adjusted sequence %s.', eventCopy.sequence);
          Calendar.Events.import(eventCopy, primaryCalId);
        } catch (retryError) {
          Logger.log('Error attempting to import event: %s.', retryError.toString());
          return false;
        }
      }
    }
  }
  return true;
}

function deleteEvent(calendarId: string, event: GoogleAppsScript.Calendar.Schema.Event): boolean {
  const primaryCalId = 'primary';
  Logger.log('Deleting primary copy for: [%s] %s', event.start ? formatEventDate(event.start) : 'undefined', event.summary);
  try {
    Calendar.Events.remove(primaryCalId, event.id);
  } catch (e) {
    if (!e.message.endsWith('Not Found')) {
      Logger.log('Error attempting to remove event: %s.', e.toString());
      return false;
    }
  }
  return true;
}

interface EventUpdated {
  authMode: GoogleAppsScript.Script.AuthMode
  calendarId: string
  triggerUid: string
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function onCalendarUpdateEvent(event: EventUpdated) {
  fetchEvents(event.calendarId, syncEvent);
}

function installTriggers() {
  const triggers = ScriptApp.getProjectTriggers();
  for (const calendarId in appConfig) {
    if (!triggers.some(trigger => trigger.getTriggerSourceId() === calendarId)) {
      Logger.log('Installing trigger for %s', calendarId)
      ScriptApp.newTrigger('onCalendarUpdateEvent')
        .forUserCalendar(calendarId)
        .onEventUpdated()
        .create()
     }
   }
}

function deleteTriggers() {
  Logger.log('Deleting all triggers')
  ScriptApp.getProjectTriggers().forEach(trigger => ScriptApp.deleteTrigger(trigger));
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function recreateTriggers() {
  deleteTriggers()
  installTriggers()
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function syncAllEvents() {
  for (const calendarId in appConfig) {
    fetchEvents(calendarId, syncEvent, true);
  }
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
function removeAllEvents() {
  for (const calendarId in appConfig) {
    fetchEvents(calendarId, deleteEvent, true);
  }
}
