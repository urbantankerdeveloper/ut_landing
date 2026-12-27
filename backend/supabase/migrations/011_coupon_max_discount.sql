alter table public.coupons
  add column if not exists max_discount_paise integer
  check (max_discount_paise is null or max_discount_paise >= 0);
