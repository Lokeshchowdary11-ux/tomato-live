import { ArrowRight, BookOpen, CheckCircle2, MapPin, ShieldCheck, Zap, MessageSquareText, Database } from 'lucide-react';
import type { ReadinessState } from '../lib/api.ts';
import type { UserRole } from '../shared/types.ts';

interface LandingPageProps {
  readiness: ReadinessState | null;
  onOpenAuth: (initialMode: 'login' | 'register', role?: UserRole) => void;
  onOpenDocs: () => void;
}

const KITCHEN_SHOWCASE = [
  {
    name: 'Forno San Marzano',
    cuisine: 'Wood-Fired Italian',
    prep: '16 min prep',
    dish: 'Margherita DOC & Diavola',
    image: '/src/assets/images/dish_woodfired_pizza_1797928182211.jpg',
  },
  {
    name: 'Kuro Noodle Bar',
    cuisine: 'Japanese Ramen',
    prep: '14 min prep',
    dish: 'Spicy Red Miso Ramen',
    image: '/src/assets/images/dish_spicy_ramen_1797928182447.jpg',
  },
  {
    name: 'Deccan Handi House',
    cuisine: 'Hyderabadi Biryani',
    prep: '22 min prep',
    dish: 'Saffron Dum Biryani',
    image: '/src/assets/images/dish_hyderabadi_biryani_1797928183031.jpg',
  },
];

const CAPABILITIES = [
  {
    num: '01.',
    title: 'Asynchronous Dispatch Engine',
    body: 'Orders marked READY write to a transactional PostgreSQL outbox and dispatch via BullMQ workers. Redis GEOSEARCH ranks online riders by proximity with controlled radius expansion and 30-second durable expiry jobs.',
  },
  {
    num: '02.',
    title: 'Double-Assignment Prevention',
    body: 'Offer acceptance locks order and rider rows in consistent order inside a single transaction, checks expiration against the database clock, and enforces activeOrdersCount <= capacity via PostgreSQL CHECK constraints.',
  },
  {
    num: '03.',
    title: 'Verified Payment Webhooks',
    body: 'Every webhook validates the raw request body using constant-time HMAC-SHA256 comparison, enforces a 5-minute timestamp tolerance, blocks conflicting event IDs, and verifies the exact order total before unlocking acceptance.',
  },
  {
    num: '04.',
    title: 'Live Tracking and AI Support',
    body: 'Server-Sent Events fan out via Redis Pub/Sub with Haversine ETA updates as riders ping every 5 seconds. Gemini function calling queries eight authorized backend tools and never invents coordinates or payment state.',
  },
];

export function LandingPage({ readiness, onOpenAuth, onOpenDocs }: LandingPageProps) {
  const pgReady = readiness?.dependencies.postgres.ok ?? false;
  const redisReady = readiness?.dependencies.redis.ok ?? false;

  return (
    <div className="bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100">
      {/* Hero Split */}
      <section className="mx-auto max-w-7xl px-6 pt-12 pb-16 lg:pt-16 lg:pb-24">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-stretch">
          <div className="lg:col-span-6 flex flex-col justify-center">
            <p className="text-sm font-medium text-tomato-500">
              City-scale dispatch architecture · 50,000 orders/day
            </p>
            <h1 className="mt-4 font-display text-[clamp(2.25rem,4vw,3.6rem)] font-bold leading-[1.08] tracking-tight text-neutral-900 dark:text-white text-balance">
              Hot meals delivered with verified speed and precision.
            </h1>
            <p className="mt-5 text-base leading-relaxed text-neutral-600 dark:text-neutral-400 max-w-xl">
              Tomato Live pairs a responsive ordering experience with a fault-tolerant backend built
              on PostgreSQL, Redis GEO, BullMQ workers, Server-Sent Events, and grounded Gemini AI
              customer support.
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => onOpenAuth('login', 'CUSTOMER')}
                className="inline-flex items-center gap-2 rounded-lg bg-tomato-500 px-5 py-3 text-sm font-semibold text-white hover:bg-tomato-600 transition-colors whitespace-nowrap shrink-0"
              >
                Open Customer Portal
                <ArrowRight className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={onOpenDocs}
                className="inline-flex items-center gap-2 rounded-lg border border-neutral-300 dark:border-neutral-700 px-5 py-3 text-sm font-semibold text-neutral-900 dark:text-neutral-100 hover:bg-neutral-50 dark:hover:bg-neutral-900 transition-colors whitespace-nowrap shrink-0"
              >
                <BookOpen className="h-4 w-4" />
                Explore API Docs
              </button>
            </div>

            <div className="mt-8 pt-6 border-t border-neutral-200 dark:border-neutral-800 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-neutral-600 dark:text-neutral-400">
              <span>PostgreSQL: {pgReady ? 'Connected' : 'External setup required'}</span>
              <span aria-hidden="true">·</span>
              <span>Redis GEO: {redisReady ? 'Connected' : 'External setup required'}</span>
              <span aria-hidden="true">·</span>
              <span>Gemini Support: {readiness?.dependencies.gemini_configured ? 'Configured' : 'Fallback ready'}</span>
            </div>
          </div>

          <div className="lg:col-span-6 relative min-h-[320px] lg:min-h-[440px] rounded-2xl overflow-hidden bg-neutral-100 dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800">
            <img
              src="/src/assets/images/hero_tomato_delivery_1797928181885.jpg"
              alt="Electric delivery scooter with crimson thermal bag parked outside a warmly lit bistro at dusk"
              referrerPolicy="no-referrer"
              className="h-full w-full object-cover"
            />
            <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-black/15 to-transparent" />
            <div className="absolute bottom-0 left-0 right-0 p-6 text-white">
              <p className="text-sm font-medium text-white/90">
                Redis GEOSEARCH · 5s GPS ingestion · 30s offer window
              </p>
              <p className="mt-1 font-display text-xl font-semibold">
                Zero double assignments under concurrent load
              </p>
            </div>
          </div>
        </div>

        {/* Full-width specification strip */}
        <div className="mt-12 grid grid-cols-2 lg:grid-cols-4 gap-6 border-y border-neutral-200 dark:border-neutral-800 py-6">
          <div>
            <p className="font-mono text-2xl font-semibold text-neutral-900 dark:text-white tabular-nums">
              5s
            </p>
            <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
              Rider GPS ping cadence in Redis GEO
            </p>
          </div>
          <div>
            <p className="font-mono text-2xl font-semibold text-neutral-900 dark:text-white tabular-nums">
              30s
            </p>
            <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
              Durable BullMQ offer expiry window
            </p>
          </div>
          <div>
            <p className="font-mono text-2xl font-semibold text-neutral-900 dark:text-white tabular-nums">
              60s
            </p>
            <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
              Inactivity threshold for offline exclusion
            </p>
          </div>
          <div>
            <p className="font-mono text-2xl font-semibold text-neutral-900 dark:text-white tabular-nums">
              100 / 300
            </p>
            <p className="mt-1 text-xs text-neutral-600 dark:text-neutral-400">
              Riders / orders stress-test target in 2 min
            </p>
          </div>
        </div>
      </section>

      {/* Featured Kitchens */}
      <section id="platform" className="mx-auto max-w-7xl px-6 py-16">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 mb-10">
          <div>
            <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-neutral-900 dark:text-white">
              Partner kitchens on the dispatch network
            </h2>
            <p className="mt-2 text-sm text-neutral-600 dark:text-neutral-400 max-w-xl">
              Seeded restaurants ready in PostgreSQL once migrations and seed scripts run. Customers
              browse menus, place idempotent orders, and track couriers live on OpenStreetMap.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onOpenAuth('register', 'CUSTOMER')}
            className="text-sm font-semibold text-tomato-500 hover:text-tomato-600 whitespace-nowrap shrink-0"
          >
            Create customer account
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          {KITCHEN_SHOWCASE.map((kitchen) => (
            <article
              key={kitchen.name}
              className="group overflow-hidden rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 transition-colors hover:border-neutral-300 dark:hover:border-neutral-700"
            >
              <div className="aspect-[4/3] overflow-hidden bg-neutral-100 dark:bg-neutral-800">
                <img
                  src={kitchen.image}
                  alt={`${kitchen.dish} from ${kitchen.name}`}
                  referrerPolicy="no-referrer"
                  className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                />
              </div>
              <div className="p-5">
                <p className="text-xs text-neutral-500 dark:text-neutral-400">
                  {kitchen.cuisine} · {kitchen.prep}
                </p>
                <h3 className="mt-1 font-display text-lg font-semibold text-neutral-900 dark:text-white">
                  {kitchen.name}
                </h3>
                <p className="mt-1 text-sm text-neutral-600 dark:text-neutral-400">
                  {kitchen.dish}
                </p>
              </div>
            </article>
          ))}
        </div>
      </section>

      {/* Architecture Capabilities */}
      <section
        id="architecture"
        className="border-t border-neutral-200 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900/40 py-20"
      >
        <div className="mx-auto max-w-7xl px-6">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-start">
            <div className="lg:col-span-5">
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-neutral-900 dark:text-white text-balance">
                Engineered for correctness under concurrency
              </h2>
              <p className="mt-3 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
                Every critical invariant—idempotent order creation, verified payment before kitchen
                acceptance, single rider assignment, and exact-once capacity release—is enforced at
                the PostgreSQL transaction layer.
              </p>

              <div className="mt-8 rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-5">
                <div className="flex items-center gap-3">
                  <img
                    src="/src/assets/images/rider_courier_portrait_1797928183596.jpg"
                    alt="Tomato Live delivery courier portrait"
                    referrerPolicy="no-referrer"
                    className="h-14 w-14 rounded-full object-cover border border-neutral-200 dark:border-neutral-700 shrink-0"
                  />
                  <div>
                    <p className="font-display text-sm font-semibold text-neutral-900 dark:text-white">
                      Fleet-safe dispatch invariants
                    </p>
                    <p className="text-xs text-neutral-600 dark:text-neutral-400">
                      Capacity limit 2 orders · Route batching · Surge awareness
                    </p>
                  </div>
                </div>
                <p className="mt-4 text-xs leading-relaxed text-neutral-600 dark:text-neutral-400">
                  Run the full stack locally or in cloud containers with Docker Compose:
                </p>
                <pre className="mt-2 overflow-x-auto rounded-lg bg-neutral-950 text-neutral-100 p-3 text-xs font-mono">
                  docker compose up --build
                </pre>
              </div>
            </div>

            <div className="lg:col-span-7 divide-y divide-neutral-200 dark:divide-neutral-800">
              {CAPABILITIES.map((cap) => (
                <div key={cap.num} className="py-6 first:pt-0 last:pb-0">
                  <h3 className="font-display text-lg font-semibold text-neutral-900 dark:text-white">
                    <span className="font-mono text-tomato-500 mr-2">{cap.num}</span>
                    {cap.title}
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
                    {cap.body}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* Role-Based Portals */}
      <section id="portals" className="mx-auto max-w-7xl px-6 py-20">
        <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-neutral-900 dark:text-white">
          Four dedicated role portals
        </h2>
        <p className="mt-2 text-sm text-neutral-600 dark:text-neutral-400 max-w-2xl">
          Strict JWT authentication and resource ownership ensure customers, kitchens, couriers, and
          operators only access authorized data and state transitions.
        </p>

        <div className="mt-10 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5">
          {[
            {
              role: 'CUSTOMER' as UserRole,
              title: 'Customer Portal',
              icon: MapPin,
              desc: 'Discover kitchens, build carts, place idempotent orders, track live GPS ETA, and chat with Gemini support.',
              cta: 'Enter as Customer',
            },
            {
              role: 'RESTAURANT' as UserRole,
              title: 'Restaurant Portal',
              icon: CheckCircle2,
              desc: 'Verify payment status, accept paid orders, track prep timers, and mark orders READY to trigger dispatch.',
              cta: 'Enter as Restaurant',
            },
            {
              role: 'RIDER' as UserRole,
              title: 'Rider Portal',
              icon: Zap,
              desc: 'Broadcast 5s GPS pings, accept offers within the 30s countdown, track capacity, and confirm pickups.',
              cta: 'Enter as Rider',
            },
            {
              role: 'ADMIN' as UserRole,
              title: 'Admin Operations',
              icon: ShieldCheck,
              desc: 'Monitor real dispatch latency, live city fleet map, delay classifications, rider utilization, and order queues.',
              cta: 'Enter as Admin',
            },
          ].map((portal) => {
            const Icon = portal.icon;
            return (
              <div
                key={portal.role}
                className="flex flex-col rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-6"
              >
                <Icon className="h-5 w-5 text-tomato-500" />
                <h3 className="mt-4 font-display text-base font-semibold text-neutral-900 dark:text-white">
                  {portal.title}
                </h3>
                <p className="mt-2 flex-1 text-sm leading-relaxed text-neutral-600 dark:text-neutral-400">
                  {portal.desc}
                </p>
                <button
                  type="button"
                  onClick={() => onOpenAuth('login', portal.role)}
                  className="mt-6 inline-flex items-center justify-between text-sm font-semibold text-tomato-500 hover:text-tomato-600 whitespace-nowrap"
                >
                  {portal.cta}
                  <ArrowRight className="h-4 w-4" />
                </button>
              </div>
            );
          })}
        </div>

        {/* External Infrastructure Notice when DB/Redis unavailable */}
        {readiness && (!pgReady || !redisReady) && (
          <div className="mt-12 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 p-6">
            <div className="flex items-start gap-3">
              <Database className="h-5 w-5 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" />
              <div>
                <h3 className="font-display text-sm font-semibold text-amber-950 dark:text-amber-200">
                  External PostgreSQL and Redis required for live operations
                </h3>
                <p className="mt-1 text-sm text-amber-900/80 dark:text-amber-200/80">
                  No mock in-memory database is used. Connect <code className="font-mono text-xs">DATABASE_URL</code> and{' '}
                  <code className="font-mono text-xs">REDIS_URL</code> (or run{' '}
                  <code className="font-mono text-xs">docker compose up --build</code>) to run migrations, seed kitchens,
                  and activate the asynchronous BullMQ dispatch worker.
                </p>
                <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs font-mono text-amber-900/90 dark:text-amber-300">
                  <span>postgres: {readiness.dependencies.postgres.ok ? 'ready' : readiness.dependencies.postgres.error || 'offline'}</span>
                  <span>redis: {readiness.dependencies.redis.ok ? 'ready' : readiness.dependencies.redis.error || 'offline'}</span>
                </div>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Quiet Footer */}
      <footer className="border-t border-neutral-200 dark:border-neutral-800 py-10">
        <div className="mx-auto max-w-7xl px-6 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-neutral-500 dark:text-neutral-400">
          <div className="flex items-center gap-4">
            <span className="font-display font-semibold text-neutral-900 dark:text-white">
              Tomato Live
            </span>
            <span>Intelligent Food Delivery &amp; Dispatch System</span>
          </div>
          <div className="flex items-center gap-6">
            <a href="/docs" className="hover:text-neutral-900 dark:hover:text-white inline-flex items-center gap-1.5">
              <MessageSquareText className="h-3.5 w-3.5" />
              Swagger UI
            </a>
            <a href="/openapi.json" className="hover:text-neutral-900 dark:hover:text-white">
              OpenAPI JSON
            </a>
            <a href="/ready" className="hover:text-neutral-900 dark:hover:text-white">
              Readiness
            </a>
            <a href="/metrics" className="hover:text-neutral-900 dark:hover:text-white">
              Metrics
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
