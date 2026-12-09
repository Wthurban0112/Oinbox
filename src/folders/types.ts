export interface CustomFolder {
  id: string;
  userId: string;
  mailboxId: string | null;
  name: string;
  color: string;
  unreadCount: number;
  threadCount: number;
  createdAt: string;
}

export interface CreateFolderInput {
  name: string;
  color?: string;
  mailboxId?: number | null;
}

export interface UpdateFolderInput {
  name?: string;
  color?: string;
}
