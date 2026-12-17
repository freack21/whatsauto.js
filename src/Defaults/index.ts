import {
  IWAutoGroupJoinedEvent,
  IWAutoGroupLeftEvent,
  IWAutoGroupMemberEvent,
  IGroupMemberUpdate,
  IWAutoMessage,
  IWAutoDeleteMessage,
  WAutoMessageUpdated,
  IWAutoHistoryMessages,
  SessionState,
  IWAutoHealth,
} from "../Types/index.js";

export abstract class CREDENTIALS {
  static DIR_NAME: string = "wa_creds";
  static PREFIX: string = "_creds";
}

export type AutoWAEvents = {
  connecting: [];
  qr: [string];
  "pairing-code": [string];
  connected: [];
  disconnected: [];
  "logged-out": [];
  /** The connection state changed (`client.state`). */
  state: [SessionState];
  /** Every `heartbeatMs` while connected. */
  heartbeat: [IWAutoHealth];

  message: [IWAutoMessage];
  "group-message": [IWAutoMessage];
  "private-message": [IWAutoMessage];
  "message-received": [IWAutoMessage];
  "group-message-received": [IWAutoMessage];
  "private-message-received": [IWAutoMessage];
  "message-sent": [IWAutoMessage];
  "group-message-sent": [IWAutoMessage];
  "private-message-sent": [IWAutoMessage];
  story: [IWAutoMessage];
  "story-received": [IWAutoMessage];
  "story-sent": [IWAutoMessage];
  reaction: [IWAutoMessage];
  "reaction-received": [IWAutoMessage];
  "reaction-sent": [IWAutoMessage];
  "group-reaction": [IWAutoMessage];
  "group-reaction-received": [IWAutoMessage];
  "group-reaction-sent": [IWAutoMessage];
  "private-reaction": [IWAutoMessage];
  "private-reaction-received": [IWAutoMessage];
  "private-reaction-sent": [IWAutoMessage];

  /** The phone's answer to `fetchMessageHistory` (never emitted as live message events). */
  "history-messages": [IWAutoHistoryMessages];
  "message-updated": [WAutoMessageUpdated];
  "group-member-update": [IGroupMemberUpdate];
  "group-joined": [IWAutoGroupJoinedEvent];
  "group-left": [IWAutoGroupLeftEvent];
  "group-member-added": [IWAutoGroupMemberEvent];
  "group-member-removed": [IWAutoGroupMemberEvent];
  "group-member-promoted": [IWAutoGroupMemberEvent];
  "group-member-demoted": [IWAutoGroupMemberEvent];

  "message-deleted": [IWAutoDeleteMessage];
};

export abstract class Messages {
  static sessionAlreadyExist = (sessionId: string): string =>
    `Session ID "${sessionId}" is already exist, Try another Session ID.`;

  static sessionNotFound = (sessionId: string): string =>
    `Session with ID "${sessionId}" Not Exist!`;

  static paremetersRequired = (props: string[] | string) =>
    `Parameter ${
      typeof props == "string" ? props : props instanceof Array ? props.join(", ") : ""
    } is required`;

  static paremetersNotValid = (props: string[] | string) =>
    `Parameter ${
      typeof props == "string" ? props : props instanceof Array ? props.join(", ") : ""
    } is not valid`;
}
