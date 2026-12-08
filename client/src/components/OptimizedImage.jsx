import { useState, useMemo, useEffect } from 'react';
import { BookOpen } from 'lucide-react';

const API_BASE = import.meta.env.VITE_API_URL?.replace(/\/api\/?$/, '') || 'http://localhost:5000';

const isKnownPlaceholder = (url) => {
  const lower = url.toLowerCase();
  return (
    lower.includes('/uploads/covers/placeholder-') ||
    lower.includes('/images/covers/default-book.png') ||
    lower.includes('via.placeholder.com')
  );
};

const FALLBACK_PALETTES = [
  { bg: 'from-[#2D142C] to-[#510A32]', accent: '#E5A323', border: 'border-[#510A32]/40' },
  { bg: 'from-[#1B3B2B] to-[#0F241A]', accent: '#D4A373', border: 'border-[#1B3B2B]/40' },
  { bg: 'from-[#1D2D44] to-[#0D1321]', accent: '#E09F3E', border: 'border-[#1D2D44]/40' },
  { bg: 'from-[#3D2645] to-[#24122B]', accent: '#F4A261', border: 'border-[#3D2645]/40' },
  { bg: 'from-[#3E2723] to-[#1F120E]', accent: '#E6B89C', border: 'border-[#3E2723]/40' },
  { bg: 'from-[#263238] to-[#141B1F]', accent: '#90CAF9', border: 'border-[#263238]/40' }
];

function pickFallbackPalette(seed) {
  const str = String(seed || 'quiro');
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  return FALLBACK_PALETTES[Math.abs(hash) % FALLBACK_PALETTES.length];
}

const OptimizedImage = ({ src, alt = 'Book Cover', author = '', genre = '', className = '', style, ...props }) => {
  const [loaded, setLoaded] = useState(false);
  const [hasError, setHasError] = useState(false);

  // Normalize image URL (handle local /uploads, HTTPS upgrades, Cloudinary, Open Library, Google Books)
  const normalizedSrc = useMemo(() => {
    if (!src || typeof src !== 'string' || !src.trim()) return '';
    let url = src.trim();
    if (isKnownPlaceholder(url)) return '';
    if (url.startsWith('/uploads')) {
      url = `${API_BASE}${url}`;
    } else if (url.startsWith('http://books.google.') || url.startsWith('http://covers.openlibrary.org')) {
      url = url.replace(/^http:\/\//i, 'https://');
    }
    if (url.includes('covers.openlibrary.org/b/') && !url.includes('default=false')) {
      url += (url.includes('?') ? '&' : '?') + 'default=false';
    }
    if (url.includes('cloudinary.com') && !url.includes('/f_auto,q_auto/')) {
      return url.replace('/upload/', '/upload/f_auto,q_auto,w_600,c_limit/');
    }
    return url;
  }, [src]);

  // Reset image load/error state whenever the source URL changes
  useEffect(() => {
    setLoaded(false);
    setHasError(false);
  }, [normalizedSrc]);

  // Visually distinguishable generated fallback cover (never masquerades as a genuine publisher cover)
  if (hasError || !normalizedSrc) {
    const palette = pickFallbackPalette(`${alt}|${genre}`);
    const displayTitle = (alt && alt !== 'Book Cover') ? alt : 'Untitled Volume';
    return (
      <div
        className={`relative w-full h-full overflow-hidden rounded-lg bg-gradient-to-br ${palette.bg} border ${palette.border} flex flex-col justify-between p-2.5 sm:p-3 text-white select-none shadow-inner ${className}`}
        style={style}
        role="img"
        aria-label={`${displayTitle} (cover unavailable)`}
      >
        {/* Decorative book spine stripe */}
        <div
          className="absolute inset-y-0 left-0 w-1.5 opacity-85"
          style={{ backgroundColor: palette.accent }}
          aria-hidden="true"
        />

        {/* Explicit indicator distinguishing synthetic fallback from genuine publisher cover */}
        <div className="pl-1.5 flex items-center justify-between gap-1">
          <span
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[7px] sm:text-[8px] font-bold uppercase tracking-wider bg-black/35 text-white/90 border border-white/15 truncate"
          >
            No Cover Photo
          </span>
          <BookOpen size={12} className="text-white/50 shrink-0" />
        </div>

        {/* Actual book title & author */}
        <div className="pl-1.5 my-auto py-1 flex flex-col justify-center">
          <span className="font-serif text-[11px] sm:text-xs font-bold text-white leading-snug line-clamp-3 drop-shadow-xs">
            {displayTitle}
          </span>
          {author && (
            <span className="text-[9px] sm:text-[10px] text-white/75 font-medium line-clamp-1 mt-1">
              by {author}
            </span>
          )}
        </div>

        {/* Genre footer */}
        <div className="pl-1.5 flex items-center justify-between border-t border-white/10 pt-1">
          <span className="text-[7px] sm:text-[8px] uppercase tracking-widest text-white/55 truncate">
            {genre || 'QUIRO Catalog'}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className={`relative w-full h-full overflow-hidden bg-[#FAF9F6] flex items-center justify-center ${className}`}>
      {!loaded && (
        <div className="absolute inset-0 bg-slate-100 animate-pulse flex items-center justify-center">
          <BookOpen size={20} className="text-slate-300" />
        </div>
      )}

      <img
        src={normalizedSrc}
        alt={alt}
        loading="lazy"
        decoding="async"
        onLoad={(e) => {
          // Reject 1x1 transparent placeholder pixels (e.g. from external cover CDNs)
          if (e.currentTarget.naturalWidth <= 1 || e.currentTarget.naturalHeight <= 1) {
            setHasError(true);
            return;
          }
          setLoaded(true);
        }}
        onError={() => setHasError(true)}
        style={style}
        className={`w-full h-full object-contain transition-opacity duration-300 ${
          loaded ? 'opacity-100' : 'opacity-0'
        }`}
        {...props}
      />
    </div>
  );
};

export default OptimizedImage;
