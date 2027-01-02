import { supabase } from '../supabase.js'

// Returns the debit transaction id, or null when the wallet cannot cover the amount.
export async function debitWalletForBooking(customerId: string, amountPaise: number): Promise<string | null> {
  const { data: debit, error } = await supabase.from('wallet_transactions')
    .insert({ customer_id: customerId, type: 'debit', amount: amountPaise / 100, status: 'completed' })
    .select('id')
    .single()
  if (error || !debit) throw error ?? new Error('Wallet debit could not be recorded')
  const { data: rows, error: balanceError } = await supabase.from('wallet_transactions')
    .select('type,amount')
    .eq('customer_id', customerId)
    .eq('status', 'completed')
  if (balanceError) {
    await supabase.from('wallet_transactions').delete().eq('id', debit.id)
    throw balanceError
  }
  const balancePaise = (rows ?? []).reduce(
    (sum, row) => sum + (row.type === 'credit' ? 1 : -1) * Math.round(Number(row.amount) * 100),
    0,
  )
  if (balancePaise < 0) {
    await supabase.from('wallet_transactions').delete().eq('id', debit.id)
    return null
  }
  return debit.id as string
}
