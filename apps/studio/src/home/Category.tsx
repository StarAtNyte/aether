/**
 * One category of templates on a page of its own, to send to someone (`#/rooms`, and `/rooms` through vercel.json; the
 * same for every category): its cards, and nothing of the visitor's projects or the other templates.
 */
import { memo, useEffect, useState, type ReactElement } from 'react';
import { useApp } from '../app/appContext';
import { Icon } from '../components/Icon';
import { lazyBoundary } from '../components/ErrorBoundary';
import { Logomark } from '../components/Logo';
import { TEMPLATE_GROUPS, isFilm, templateBySlug, templatesInGroup, type FilmTemplate } from '../lib/examples';
import type { CategoryPath } from '../lib/router';
import { TemplateCard } from './cards';

const FilmDialog = lazyBoundary(async () => ({ default: (await import('./FilmDialog')).default }), { what: 'film player', fallback: null, variant: 'inline' });

/** Copies the address of a category's page. */
export const CopyCategoryLink = memo(function CopyCategoryLink({ path, label }: { path: CategoryPath; label: string }): ReactElement {
  const [copied, setCopied] = useState(false);
  const copy = async (): Promise<void> => {
    const link = `${location.origin}/${path}`;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      window.prompt('Copy this link', link);
    }
  };
  return (
    <button type="button" className="btn btn--sm" onClick={() => void copy()} title={`Copy a link to a page with only ${label}`} aria-label={`Copy link to ${label}`}>
      <Icon name={copied ? 'check' : 'link'} />
      <span aria-live="polite">{copied ? 'Link copied' : 'Copy link'}</span>
    </button>
  );
});

export const Category = memo(function Category({ path }: { path: CategoryPath }): ReactElement {
  const { navigate } = useApp();
  const [film, setFilm] = useState<FilmTemplate | null>(null);
  const group = TEMPLATE_GROUPS.find((g) => g.path === path)!;
  useEffect(() => {
    document.title = `${group.title} · Aether`;
  }, [group]);
  const pick = (slug: string): void => {
    const t = templateBySlug(slug);
    if (t && isFilm(t)) setFilm(t);
    else navigate({ name: 'new', template: slug });
  };
  return (
    <main className="category-page">
      <div className="home__content">
        <span className="sidebar__brand">
          <Logomark size={22} />
          <span className="sidebar__name">Aether</span>
        </span>
        <section className="home-section" aria-labelledby="h-category">
          <h1 id="h-category" className="section-head__title">
            {group.title}
          </h1>
          <p className="home-section__lead">{group.lead}</p>
          <div className="template-grid">
            {templatesInGroup(group.id).map((t, i) => (
              <TemplateCard key={t.slug} template={t} onPick={pick} eager={i < 4} />
            ))}
          </div>
        </section>
      </div>
      {film && <FilmDialog template={film} onClose={() => setFilm(null)} />}
    </main>
  );
});
