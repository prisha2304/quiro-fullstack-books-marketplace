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

  // Attractive editorial literary book-cover fallback when URL is missing, invalid, or fails to load
  if (hasError || !normalizedSrc) {
    return (
      <div
        className={`relative overflow-hidden bg-gradient-to-br from-[#FBF8F3] via-[#F4ECE0] to-[#EAE0D0] border border-[#D8CBB8] rounded-lg flex flex-col items-center justify-between text-center p-3.5 text-stone-700 select-none shadow-inner ${className}`}
        style={style}
        role="img"
        aria-label={alt}
      >
        <div className="absolute inset-y-0 left-0 w-1.5 bg-[#5E1B3A]/85" />
        <div className="w-full pt-1">
          <span className="text-[8px] font-bold tracking-[0.2em] text-[#5E1B3A]/75 uppercase block truncate">
            {genre || 'QUIRO Edition'}
          </span>
          <div className="w-8 h-[1px] bg-[#C8A24D]/60 mx-auto mt-1.5" />
        </div>
        <div className="my-auto px-1.5 py-2 flex flex-col items-center">
          <BookOpen size={18} className="mb-1.5 text-[#5E1B3A]/70 shrink-0" />
          <span className="font-serif text-[11px] font-bold text-slate-900 line-clamp-3 leading-snug">
            {alt || 'Literary Volume'}
          </span>
          {author && (
            <span className="text-[9px] font-medium text-stone-600 line-clamp-1 mt-1">
              {author}
            </span>
          )}
        </div>
        <div className="w-full pb-0.5">
          <div className="w-8 h-[1px] bg-[#C8A24D]/60 mx-auto mb-1" />
          <span className="text-[7px] font-extrabold tracking-[0.25em] text-[#5E1B3A]/70 uppercase">
            QUIRO
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className={`relative overflow-hidden bg-slate-50 flex items-center justify-center ${className}`}>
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
        onLoad={() => setLoaded(true)}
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
