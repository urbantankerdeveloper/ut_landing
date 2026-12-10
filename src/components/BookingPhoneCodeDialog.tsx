import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react'
import { MessageCircle, MessageSquare } from 'lucide-react'
import { Modal } from './Modal'

export function BookingPhoneCodeDialog({ phone, channel, busy, onVerify, onClose }: {
  phone: string
  channel: 'whatsapp' | 'sms'
  busy: boolean
  onVerify: (code: string) => Promise<void>
  onClose: () => void
}) {
  const [digits, setDigits] = useState(Array.from({ length: 6 }, () => ''))
  const [error, setError] = useState<string | null>(null)
  const inputRefs = useRef<Array<HTMLInputElement | null>>([])
  const lastAutoVerifyCode = useRef<string | null>(null)
  const verifyingCode = useRef<string | null>(null)

  const verify = useCallback(async (code: string) => {
    if (busy || verifyingCode.current !== null) return false
    if (code.length !== 6) {
      setError('Enter the 6-digit code.')
      return false
    }
    verifyingCode.current = code
    setError(null)
    try {
      await onVerify(code)
    } catch (verificationError) {
      setError(verificationError instanceof Error ? verificationError.message : 'The code could not be verified.')
    } finally {
      verifyingCode.current = null
    }
    return true
  }, [busy, onVerify])

  useEffect(() => inputRefs.current[0]?.focus(), [])

  useEffect(() => {
    if (busy) return
    const code = digits.join('')
    if (code.length !== 6 || lastAutoVerifyCode.current === code) return
    void verify(code).then((started) => {
      if (started) lastAutoVerifyCode.current = code
    })
  }, [digits, busy, verify])

  function pasteCode(event: ClipboardEvent<HTMLInputElement>) {
    const pasted = event.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6)
    if (!pasted) return
    event.preventDefault()
    setDigits([...pasted, ...Array.from({ length: 6 - pasted.length }, () => '')])
    lastAutoVerifyCode.current = null
    inputRefs.current[Math.min(pasted.length, 5)]?.focus()
  }

  function changeDigit(index: number, value: string) {
    const entered = value.replace(/\D/g, '')
    const next = [...digits]
    if (entered.length > 1) {
      entered.slice(0, 6).split('').forEach((digit, offset) => { next[offset] = digit })
      lastAutoVerifyCode.current = null
      setDigits(next)
      inputRefs.current[Math.min(entered.length, 5)]?.focus()
      return
    }
    next[index] = entered
    lastAutoVerifyCode.current = null
    setDigits(next)
    if (entered && index < 5) inputRefs.current[index + 1]?.focus()
  }

  function keyDown(index: number, event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Backspace' && !digits[index] && index > 0) inputRefs.current[index - 1]?.focus()
    if (event.key === 'ArrowLeft' && index > 0) inputRefs.current[index - 1]?.focus()
    if (event.key === 'ArrowRight' && index < 5) inputRefs.current[index + 1]?.focus()
  }

  return <Modal title="Verify booking phone" onClose={onClose} contentClassName="booking-phone-code-modal">
    <div className="booking-phone-code-content">
      <p className={`otp-delivery otp-delivery-${channel}`}>
        {channel === 'whatsapp' ? <MessageCircle size={18} aria-hidden="true" /> : <MessageSquare size={18} aria-hidden="true" />}
        <span>Enter the code sent via {channel === 'whatsapp' ? 'WhatsApp' : 'SMS'} to +91 {phone}.</span>
      </p>
      <div className="booking-phone-code-inputs" role="group" aria-label="6-digit verification code">
        {digits.map((digit, index) => <input
          key={index}
          ref={(element) => { inputRefs.current[index] = element }}
          aria-label={`Digit ${index + 1} of 6`}
          inputMode="numeric"
          autoComplete="off"
          maxLength={1}
          disabled={busy}
          value={digit}
          onChange={(event) => changeDigit(index, event.target.value)}
          onKeyDown={(event) => keyDown(index, event)}
          onPaste={pasteCode}
        />)}
      </div>
      {error && <p className="profile-dialog-error" role="alert">{error}</p>}
      <p className="phone-verify-help" role="status" aria-live="polite">
        {busy ? 'Verifying code…' : 'Enter all 6 digits to verify automatically.'}
      </p>
    </div>
  </Modal>
}
