import { useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react'
import { Modal } from './Modal'

type Props = {
  channel: 'mobile' | 'email'
  destination: string
  deliveryMethod?: 'whatsapp' | 'sms'
  onClose: () => void
  onUseCode: (code: string) => void
}

const emptyDigits = () => Array.from({ length: 6 }, () => '')

export function SignupOtpDialog({ channel, destination, deliveryMethod, onClose, onUseCode }: Props) {
  const [digits, setDigits] = useState(emptyDigits)
  const inputRefs = useRef<Array<HTMLInputElement | null>>([])

  useEffect(() => {
    inputRefs.current[0]?.focus()
  }, [])

  function changeDigit(index: number, value: string) {
    const entered = value.replace(/\D/g, '')
    const next = [...digits]
    if (entered.length > 1) {
      entered.slice(0, 6 - index).split('').forEach((digit, offset) => { next[index + offset] = digit })
      setDigits(next)
      inputRefs.current[Math.min(index + entered.length, 5)]?.focus()
      return
    }
    next[index] = entered
    setDigits(next)
    if (entered && index < 5) inputRefs.current[index + 1]?.focus()
  }

  function pasteCode(event: ClipboardEvent<HTMLInputElement>) {
    const entered = event.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6)
    if (!entered) return
    event.preventDefault()
    setDigits([...entered, ...Array.from({ length: 6 - entered.length }, () => '')])
    inputRefs.current[Math.min(entered.length, 5)]?.focus()
  }

  function handleKeyDown(index: number, event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Backspace' && !digits[index] && index > 0) inputRefs.current[index - 1]?.focus()
    if (event.key === 'ArrowLeft' && index > 0) inputRefs.current[index - 1]?.focus()
    if (event.key === 'ArrowRight' && index < 5) inputRefs.current[index + 1]?.focus()
  }

  const complete = digits.every(Boolean)
  return <Modal
    title={`Verify your ${channel === 'mobile' ? 'mobile number' : 'email'}`}
    onClose={onClose}
    contentClassName="signup-otp-modal"
  >
    <div className="signup-otp-content">
      <p>{channel === 'mobile'
        ? `Enter the code sent by ${deliveryMethod === 'whatsapp' ? 'WhatsApp' : 'SMS'} to ${destination}.`
        : `Enter the code sent to ${destination}.`}</p>
      <div className="signup-otp-inputs" role="group" aria-label={`${channel} 6-digit verification code`}>
        {digits.map((digit, index) => <input
          key={index}
          ref={(element) => { inputRefs.current[index] = element }}
          aria-label={`Digit ${index + 1} of 6`}
          autoComplete={index === 0 ? 'one-time-code' : 'off'}
          inputMode="numeric"
          maxLength={1}
          value={digit}
          onChange={(event) => changeDigit(index, event.target.value)}
          onKeyDown={(event) => handleKeyDown(index, event)}
          onPaste={pasteCode}
        />)}
      </div>
      <p className="signup-otp-note">Both codes are checked when you create your account.</p>
      <button className="button button-primary button-large" type="button" onClick={() => onUseCode(digits.join(''))} disabled={!complete}>
        Use code
      </button>
    </div>
  </Modal>
}
