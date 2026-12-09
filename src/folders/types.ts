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

export type RuleMatchField = 'sender_email' | 'sender_domain' | 'subject' | 'body_or_subject';
export type RuleMatchOperator = 'contains' | 'equals' | 'ends_with';

export interface FolderRoutingRule {
  id: string;
  userId: string;
  mailboxId: string | null;
  folderId: string;
  folderName?: string;
  folderColor?: string;
  name: string;
  matchField: RuleMatchField;
  matchOperator: RuleMatchOperator;
  matchValue: string;
  markAsRead: boolean;
  isActive: boolean;
  priority: number;
  createdAt: string;
}

export interface CreateFolderRuleInput {
  name: string;
  mailboxId?: number | null;
  folderId: string;
  matchField: RuleMatchField;
  matchOperator: RuleMatchOperator;
  matchValue: string;
  markAsRead?: boolean;
  isActive?: boolean;
  priority?: number;
}

export interface UpdateFolderRuleInput {
  name?: string;
  mailboxId?: number | null;
  folderId?: string;
  matchField?: RuleMatchField;
  matchOperator?: RuleMatchOperator;
  matchValue?: string;
  markAsRead?: boolean;
  isActive?: boolean;
  priority?: number;
}

export interface FolderRuleMatch {
  ruleId: string;
  ruleName: string;
  folderId: string;
  markAsRead: boolean;
}

export interface RunFolderRulesResult {
  scanned: number;
  filed: number;
  markedRead: number;
}

export interface QuickFolderRuleInput {
  threadId: number;
  senderEmail: string;
  matchType: 'exact_email' | 'entire_domain';
  folderId?: string | null;
  newFolderName?: string | null;
  newFolderColor?: string | null;
  markAsRead?: boolean;
  moveExisting?: boolean;
}

export interface QuickFolderRuleResult {
  rule: FolderRoutingRule;
  folder: CustomFolder;
  movedCount: number;
}
