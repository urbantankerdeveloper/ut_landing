import { MutationCache, QueryCache, QueryClient } from '@tanstack/react-query'
import { ApiError } from '../api/client'
import { describeError, notifyError, wasReported } from '../utils/notify'

// Network and timeout failures are retried inside apiFetch for GETs, so the query layer only retries server errors.
const retryTransientFailures = (failureCount: number, error: Error) =>
  failureCount < 2 && error instanceof ApiError && error.status >= 500

// apiFetch already toasts API and network failures. These handlers cover everything else.
function reportUnhandled(error: unknown) {
  if (!wasReported(error)) notifyError(describeError(error))
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: reportUnhandled }),
  mutationCache: new MutationCache({ onError: reportUnhandled }),
  defaultOptions: {
    queries: {
      staleTime: 60_000,
      gcTime: 15 * 60_000,
      retry: retryTransientFailures,
      refetchOnWindowFocus: false,
    },
  },
})
