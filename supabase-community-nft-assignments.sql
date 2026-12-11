-- Persistent, unique temporary NFT assignments for the FROGINALS community map.
-- Run once in the Supabase SQL Editor.
create table if not exists public.froginalarmy_community_nft_assignments (
  discord_user_id text primary key,
  nft_mint text not null unique,
  nft_name text not null default 'FROGINAL DOGS',
  nft_image_url text,
  assigned_at timestamptz not null default now(),
  constraint froginalarmy_community_discord_id_format check (discord_user_id ~ '^[0-9]{17,20}$'),
  constraint froginalarmy_community_nft_mint_not_empty check (char_length(nft_mint) > 0),
  constraint froginalarmy_community_image_https check (nft_image_url is null or nft_image_url like 'https://%')
);
create index if not exists froginalarmy_community_assignments_mint_idx
  on public.froginalarmy_community_nft_assignments(nft_mint);
alter table public.froginalarmy_community_nft_assignments enable row level security;
revoke all on table public.froginalarmy_community_nft_assignments from anon, authenticated;
grant all on table public.froginalarmy_community_nft_assignments to service_role;
