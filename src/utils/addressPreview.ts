export function lastThreeAddressComponents(address: string) {
  return address.split(',').map((part) => part.trim()).filter(Boolean).slice(-3).join(', ')
}
