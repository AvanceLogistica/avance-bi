-- Rode isto no SQL Editor do Supabase. Pode rodar mais de uma vez sem problema.
-- RASTREIO DE CAMINHÕES (Combitrans ⇄ Moto Honda)
--   motorista.html  → celular do motorista (sem login: o QR colado no caminhão traz um código secreto)
--   rastreio.html   → painel da TV com o mapa ao vivo

-- 1) os dois locais (a posição é marcada no mapa da tela de configuração ou pela 1ª leitura do QR do local)
create table if not exists rastreio_pontos (
  codigo text primary key,
  nome text not null,
  lat double precision,
  lng double precision,
  raio_m integer not null default 250,
  atualizado_em timestamptz not null default now()
);
insert into rastreio_pontos (codigo, nome) values ('combitrans','Combitrans'), ('honda','Moto Honda') on conflict (codigo) do nothing;

-- 2) código secreto de cada caminhão (vai no QR colado no caminhão)
create table if not exists rastreio_veiculos (
  veiculo_id uuid primary key references frota_veiculos(id) on delete cascade,
  token text not null unique default substr(md5(random()::text || clock_timestamp()::text), 1, 12),
  ativo boolean not null default true,
  created_at timestamptz not null default now()
);
insert into rastreio_veiculos (veiculo_id) select id from frota_veiculos on conflict (veiculo_id) do nothing;

-- 3) última posição de cada caminhão (mapa ao vivo) e trilha (histórico, 1 ponto por minuto)
create table if not exists rastreio_ultima (
  veiculo_id uuid primary key references frota_veiculos(id) on delete cascade,
  lat double precision not null,
  lng double precision not null,
  precisao real,
  velocidade real,
  motorista text,
  em timestamptz not null default now()
);
create table if not exists rastreio_trilha (
  id bigserial primary key,
  veiculo_id uuid not null references frota_veiculos(id) on delete cascade,
  lat double precision not null,
  lng double precision not null,
  precisao real,
  velocidade real,
  em timestamptz not null default now()
);
create index if not exists rastreio_trilha_em on rastreio_trilha (em);
create index if not exists rastreio_trilha_vei on rastreio_trilha (veiculo_id, em);

-- 4) eventos: início/fim de turno, leitura do QR do local (abertura da operação), chegada e saída (pelo GPS)
create table if not exists rastreio_eventos (
  id bigserial primary key,
  veiculo_id uuid not null references frota_veiculos(id) on delete cascade,
  motorista text,
  tipo text not null check (tipo in ('turno_inicio','turno_fim','operacao','chegada','saida')),
  ponto text,
  lat double precision,
  lng double precision,
  precisao real,
  em timestamptz not null default now()
);
create index if not exists rastreio_eventos_em on rastreio_eventos (em);
create index if not exists rastreio_eventos_vei on rastreio_eventos (veiculo_id, em);

-- 5) quem vê: Diretoria, Operacional, Líder, Monitoramento, Coordenação, TV ou extra "rastreio";
--    quem configura (locais e QR Codes): os mesmos, menos a TV
create or replace function acesso_rastreio()
returns boolean language sql security definer stable set search_path = public as $$
  select exists (select 1 from user_roles where user_id = auth.uid() and papel in ('diretor','operacional','lider','monitoramento','coordenacao','tv')) or tem_pagina_extra('rastreio');
$$;
create or replace function admin_rastreio()
returns boolean language sql security definer stable set search_path = public as $$
  select exists (select 1 from user_roles where user_id = auth.uid() and papel in ('diretor','operacional','lider','monitoramento','coordenacao')) or tem_pagina_extra('rastreio');
$$;

alter table rastreio_pontos enable row level security;
alter table rastreio_veiculos enable row level security;
alter table rastreio_ultima enable row level security;
alter table rastreio_trilha enable row level security;
alter table rastreio_eventos enable row level security;

drop policy if exists "rastreio_pontos_ver" on rastreio_pontos;
create policy "rastreio_pontos_ver" on rastreio_pontos for select to authenticated using (acesso_rastreio());
drop policy if exists "rastreio_pontos_admin" on rastreio_pontos;
create policy "rastreio_pontos_admin" on rastreio_pontos for all to authenticated using (admin_rastreio()) with check (admin_rastreio());
drop policy if exists "rastreio_veiculos_admin" on rastreio_veiculos;
create policy "rastreio_veiculos_admin" on rastreio_veiculos for all to authenticated using (admin_rastreio()) with check (admin_rastreio());
drop policy if exists "rastreio_ultima_ver" on rastreio_ultima;
create policy "rastreio_ultima_ver" on rastreio_ultima for select to authenticated using (acesso_rastreio());
drop policy if exists "rastreio_trilha_ver" on rastreio_trilha;
create policy "rastreio_trilha_ver" on rastreio_trilha for select to authenticated using (acesso_rastreio());
drop policy if exists "rastreio_eventos_ver" on rastreio_eventos;
create policy "rastreio_eventos_ver" on rastreio_eventos for select to authenticated using (acesso_rastreio());
drop policy if exists "rastreio_eventos_admin" on rastreio_eventos;
create policy "rastreio_eventos_admin" on rastreio_eventos for delete to authenticated using (admin_rastreio());
-- a TV também precisa ler a lista de caminhões
drop policy if exists "frota_veiculos_select_tv" on frota_veiculos;
create policy "frota_veiculos_select_tv" on frota_veiculos for select to authenticated using (eh_tv());

-- 6) funções que o celular do motorista chama (sem login; só funcionam com o código do QR do caminhão)
create or replace function rastreio_veiculo(p_token text)
returns json language sql security definer stable set search_path = public as $$
  select json_build_object('veiculo_id', v.id, 'ordem', v.ordem, 'placa', v.placa, 'motorista', v.motorista,
    'pontos', (select json_agg(json_build_object('codigo', p.codigo, 'nome', p.nome, 'lat', p.lat, 'lng', p.lng, 'raio_m', p.raio_m)) from rastreio_pontos p))
  from rastreio_veiculos r join frota_veiculos v on v.id = r.veiculo_id
  where r.token = p_token and r.ativo;
$$;

-- hora enviada pelo celular (vale para leituras feitas sem internet e enviadas depois); fora do razoável, usa a do servidor
create or replace function rastreio_hora(p_em timestamptz)
returns timestamptz language sql stable as $$
  select case when p_em is null then now() when p_em > now() + interval '5 minutes' or p_em < now() - interval '24 hours' then now() else p_em end;
$$;

create or replace function rastreio_evento(p_token text, p_tipo text, p_ponto text, p_lat double precision, p_lng double precision,
  p_precisao real, p_motorista text, p_em timestamptz default null)
returns text language plpgsql security definer set search_path = public as $$
declare v_id uuid;
begin
  select veiculo_id into v_id from rastreio_veiculos where token = p_token and ativo;
  if v_id is null then raise exception 'QR do caminhão inválido ou desativado'; end if;
  if p_tipo not in ('turno_inicio','turno_fim','operacao','chegada','saida') then raise exception 'tipo inválido'; end if;
  if p_ponto is not null and not exists (select 1 from rastreio_pontos where codigo = p_ponto) then raise exception 'local inválido'; end if;
  insert into rastreio_eventos (veiculo_id, motorista, tipo, ponto, lat, lng, precisao, em)
  values (v_id, left(p_motorista, 80), p_tipo, p_ponto, p_lat, p_lng, p_precisao, rastreio_hora(p_em));
  -- 1ª leitura do QR de um local ainda sem posição marca o local no mapa
  if p_tipo = 'operacao' and p_lat is not null and coalesce(p_precisao, 999) <= 150 then
    update rastreio_pontos set lat = p_lat, lng = p_lng, atualizado_em = now() where codigo = p_ponto and lat is null;
  end if;
  return 'ok';
end $$;

create or replace function rastreio_posicao(p_token text, p_lat double precision, p_lng double precision,
  p_precisao real, p_velocidade real, p_motorista text, p_em timestamptz default null)
returns text language plpgsql security definer set search_path = public as $$
declare v_id uuid; v_em timestamptz := rastreio_hora(p_em);
begin
  select veiculo_id into v_id from rastreio_veiculos where token = p_token and ativo;
  if v_id is null then raise exception 'QR do caminhão inválido ou desativado'; end if;
  insert into rastreio_ultima (veiculo_id, lat, lng, precisao, velocidade, motorista, em)
  values (v_id, p_lat, p_lng, p_precisao, p_velocidade, left(p_motorista, 80), v_em)
  on conflict (veiculo_id) do update set lat = excluded.lat, lng = excluded.lng, precisao = excluded.precisao,
    velocidade = excluded.velocidade, motorista = excluded.motorista, em = excluded.em
  where rastreio_ultima.em <= excluded.em;
  if not exists (select 1 from rastreio_trilha where veiculo_id = v_id and em > v_em - interval '50 seconds' and em <= v_em) then
    insert into rastreio_trilha (veiculo_id, lat, lng, precisao, velocidade, em) values (v_id, p_lat, p_lng, p_precisao, p_velocidade, v_em);
  end if;
  -- limpeza: trilha com mais de 60 dias sai do banco (o plano grátis tem limite de espaço)
  if random() < 0.002 then delete from rastreio_trilha where em < now() - interval '60 days'; end if;
  return 'ok';
end $$;

grant execute on function rastreio_veiculo(text) to anon, authenticated;
grant execute on function rastreio_evento(text, text, text, double precision, double precision, real, text, timestamptz) to anon, authenticated;
grant execute on function rastreio_posicao(text, double precision, double precision, real, real, text, timestamptz) to anon, authenticated;

notify pgrst, 'reload schema';
select 'ok — Rastreio pronto' as resultado;
