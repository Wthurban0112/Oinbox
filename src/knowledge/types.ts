export interface KnowledgeSnippet {
  id: string;
  userId: string;
  mailboxId: string;
  title: string;
  keywords: string;
  content: string;
  isActive: boolean;
  createdAt: string;
}

export interface KnowledgeSnippetInput {
  title: string;
  keywords?: string;
  content: string;
  isActive?: boolean;
}
