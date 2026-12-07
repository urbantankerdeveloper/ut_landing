import { useState, type FormEvent } from 'react'
import { FileText, Upload } from 'lucide-react'
import { demoDataEnabled } from '../constants/demo'
import { useFileUpload } from '../hooks/useFrontendFeatures'
import { useCreateVendorDocument, useUpdateVendorDocument, useVendorDocuments } from '../hooks/useVendorData'
import { vendorContent as c } from '../content/vendor'
import { uploadMimeTypes, validateAndPrepareFiles } from '../utils/fileUploads'

export function VendorDocumentsPanel({ onNotice }: { onNotice: (message: string) => void }) {
  const query = useVendorDocuments(); const create = useCreateVendorDocument(); const update = useUpdateVendorDocument(); const upload = useFileUpload()
  const [uploadError, setUploadError] = useState<string | null>(null)
  async function validateSelection(input: HTMLInputElement) {
    const file = input.files?.[0]
    if (!file) { setUploadError(null); return }
    try {
      await validateAndPrepareFiles([file], uploadMimeTypes.documents, 1)
      setUploadError(null)
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : c.documents.uploadFailed)
      input.value = ''
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const file = values.get('file')
    const documentType = String(values.get('documentType') || '')
    const expiresOn = String(values.get('expiresOn') || '') || undefined
    if (!(file instanceof File) || !file.size || !documentType) return
    try {
      const [preparedFile] = await validateAndPrepareFiles([file], uploadMimeTypes.documents, 1)
      const signed = await upload.upload(preparedFile, 'vendor', documentType)
      await create.mutateAsync({ documentType, objectKey: signed.path, expiresOn })
      event.currentTarget.reset()
      setUploadError(null)
      onNotice(c.documents.uploaded)
    } catch (error) {
      setUploadError(error instanceof Error ? error.message : c.documents.uploadFailed)
      onNotice(c.documents.uploadFailed)
    }
  }
  const [expiryCutoff] = useState(() => Date.now() + 30 * 24 * 60 * 60 * 1000)
  function isExpiring(date?: string) { return Boolean(date && new Date(date).getTime() < expiryCutoff) }
  if (!demoDataEnabled && query.isLoading) return <section className="workspace-view-panel" role="status"><h2>{c.documents.loading}</h2></section>
  if (!demoDataEnabled && query.isError) return <section className="workspace-view-panel" role="alert"><h2>{c.documents.unavailable}</h2><button className="button button-primary" onClick={() => query.refetch()}>{c.common.retry}</button></section>
  return <section className="workspace-view-panel vendor-management-panel"><div className="view-panel-heading"><div><p className="eyebrow">{c.documents.eyebrow}</p><h2>{c.documents.heading}</h2></div></div><form className="customer-inline-form" onSubmit={submit}><label>{c.documents.documentType}<select name="documentType" defaultValue="vehicle_registration">{c.documents.documentTypes.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label><label>{c.documents.expiresOn}<input name="expiresOn" type="date" required /></label><label>{c.documents.file}<input name="file" type="file" accept="image/jpeg,image/png,image/webp,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,.jpg,.jpeg,.png,.webp,.pdf,.doc,.docx" onChange={(event) => void validateSelection(event.currentTarget)} required /></label>{uploadError && <p role="alert">{uploadError}</p>}<button className="button button-primary" disabled={(upload.progress > 0 && upload.progress < 100) || create.isPending}><Upload size={15} /> {upload.progress > 0 && upload.progress < 100 ? c.documents.uploading(upload.progress) : c.documents.upload}</button></form><div className="vendor-document-list">{(query.data ?? []).map((document) => <article key={document.id}><FileText size={18} /><div><b>{document.document_type}</b><p className={isExpiring(document.expires_on) ? 'document-expiring' : ''}>{document.expires_on ? (isExpiring(document.expires_on) ? c.documents.expiresRenewSoon(document.expires_on) : c.documents.expires(document.expires_on)) : c.documents.noExpiry}</p></div><span className="status-tag">{document.verification}</span><label>{c.documents.updateExpiry}<input type="date" defaultValue={document.expires_on ?? ''} onChange={(event) => update.mutate({ id: document.id, payload: { expiresOn: event.target.value } }, { onSuccess: () => onNotice(c.documents.expiryUpdated), onError: () => onNotice(c.documents.expiryUpdateFailed) })} /></label></article>)}{!query.data?.length && <div className="admin-empty-state">{c.documents.empty}</div>}</div></section>
}

