// React Query hooks for Custom Email Folders CRUD & Move to Folder actions.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { del, get, post } from '../../web/lib/api';
import type { CreateFolderInput, CustomFolder } from '../types';

export function useCustomFolders() {
  return useQuery({
    queryKey: ['folders'],
    queryFn: () => get<{ folders: CustomFolder[] }>('/folders').then((r) => r.folders),
    staleTime: 30_000,
  });
}

export function useCreateFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateFolderInput) =>
      post<{ folder: CustomFolder }>('/folders', input).then((r) => r.folder),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['folders'] });
    },
  });
}

export function useDeleteFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (folderId: string) =>
      del<{ ok: boolean; movedBackToInbox: number }>(`/folders/${encodeURIComponent(folderId)}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['folders'] });
      void qc.invalidateQueries({ queryKey: ['threads'] });
      void qc.invalidateQueries({ queryKey: ['thread'] });
      void qc.invalidateQueries({ queryKey: ['mailboxes'] });
    },
  });
}

export function useMoveToFolder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ threadIds, folderId }: { threadIds: number[]; folderId: string | null }) =>
      post<{ ok: boolean; updated: number; folderId: string | null }>('/folders/move', { threadIds, folderId }),
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: ['folders'] });
      void qc.invalidateQueries({ queryKey: ['threads'] });
      void qc.invalidateQueries({ queryKey: ['mailboxes'] });
      for (const id of vars.threadIds) {
        void qc.invalidateQueries({ queryKey: ['thread', id] });
      }
    },
  });
}
