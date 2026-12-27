import "server-only";
import { AppError } from "@/server/errors";

/** Only a matching sender, workspace, thread, client ID and saved question qualify. */
export class SavedQuestionConflict extends AppError {
  readonly reason = "message_already_saved";

  constructor(readonly conversationId: string, readonly clientMessageId: string, readonly userMessageId: string) {
    super("conflict", "This message was already sent.");
  }
}
