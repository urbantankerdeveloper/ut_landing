import { supabase } from '../supabase.js'

export const profileAvatarBucket = 'profile-avatars'
export const profileAvatarMaxBytes = 3 * 1024 * 1024
export const profileAvatarUrlExpirySeconds = 60 * 60 * 24 * 30

export async function signedProfileAvatarUrl(path: string | null | undefined) {
  if (!path) return null
  const { data, error } = await supabase.storage
    .from(profileAvatarBucket)
    .createSignedUrl(path, profileAvatarUrlExpirySeconds)
  if (error || !data) throw new Error(`Profile picture link could not be created: ${error?.message ?? 'No signed URL returned.'}`)
  return data.signedUrl
}
