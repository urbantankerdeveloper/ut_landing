import { supabase } from '../supabase.js'

export const profileAvatarBucket = 'profile-avatars'
export const profileAvatarMaxBytes = 3 * 1024 * 1024
export const profileAvatarUrlExpirySeconds = 60 * 60 * 24 * 30
export const driverProfileAvatarUrlExpirySeconds = 60 * 60

export async function signedProfileAvatarUrl(path: string | null | undefined) {
  if (!path) return null
  const { data, error } = await supabase.storage
    .from(profileAvatarBucket)
    .createSignedUrl(path, profileAvatarUrlExpirySeconds)
  if (error || !data) throw new Error(`Profile picture link could not be created: ${error?.message ?? 'No signed URL returned.'}`)
  return data.signedUrl
}

export async function signedDriverProfilePhotoUrl(authUserId: string) {
  const { data: driver, error: driverError } = await supabase.from('drivers')
    .select('id')
    .eq('auth_user_id', authUserId)
    .maybeSingle()
  if (driverError) {
    throw new Error(`Driver profile photo lookup failed: ${driverError.message}`)
  }
  if (!driver) return null

  const { data: document, error: documentError } = await supabase.from('documents')
    .select('object_key')
    .eq('owner_type', 'driver')
    .eq('owner_id', driver.id)
    .eq('document_type', 'profile_photo')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (documentError) {
    throw new Error(`Driver profile photo document lookup failed: ${documentError.message}`)
  }
  if (!document) return null

  const { data, error } = await supabase.storage
    .from('urban-tanker-documents')
    .createSignedUrl(document.object_key, driverProfileAvatarUrlExpirySeconds)
  if (error || !data) {
    throw new Error(`Driver profile photo link could not be created: ${error?.message ?? 'No signed URL returned.'}`)
  }
  return data.signedUrl
}
