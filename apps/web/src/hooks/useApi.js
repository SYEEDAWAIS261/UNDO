import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../services/api.js';
import { useToast } from '../contexts/ToastContext.jsx';

/** Reads an endpoint. `data` is the payload and `meta` the paging information. */
export function useGet(path, params, { enabled = true, keep = false, ...options } = {}) {
  const query = useQuery({
    queryKey: [path, params || {}], queryFn: () => api.get(path, params), enabled: Boolean(path) && enabled,
    ...(keep ? { placeholderData: keepPreviousData } : {}), ...options,
  });
  return { ...query, data: query.data?.data, meta: query.data?.meta };
}

/**
 * Runs a write. Afterwards every cached read is refreshed, because one change (an approved
 * restore, say) shows up in history, counts, notifications and incidents at once.
 * Errors appear as a toast unless `quiet` is set and the caller shows them itself.
 */
export function useAct(action, { success, quiet = false, onSuccess } = {}) {
  const client = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: action,
    onSuccess: async (result, variables) => {
      const text = typeof success === 'function' ? success(result?.data, variables) : success;
      if (text) toast.success(text);
      client.invalidateQueries();
      await onSuccess?.(result?.data, variables);
    },
    onError: (error) => { if (!quiet) toast.error(error.message); },
  });
}
