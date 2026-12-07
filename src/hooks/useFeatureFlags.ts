import { useQuery } from '@tanstack/react-query'
import { configApi } from '../api/config'

export function useFeatureFlags() {
  return useQuery({
    queryKey: ['config', 'flags'],
    queryFn: ({ signal }) => configApi.featureFlags(signal),
    staleTime: 60_000,
    retry: false,
  })
}
