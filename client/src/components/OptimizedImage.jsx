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

  // Clean, consistent unavailable-cover state when no genuine cover image is available
  if (hasError || !normalizedSrc) {
    return (
      <div
        className={`w-full h-full bg-[#FAF9F6] border border-[#DCE2E8] rounded-lg flex flex-col items-center justify-center text-center p-3 text-stone-500 select-none ${className}`}
        style={style}
        role="img"
        aria-label={alt}
      >
        <BookOpen size={20} className="mb-1.5 text-stone-400 shrink-0" />
        <span className="font-serif text-[11px] font-semibold text-slate-700 line-clamp-2 leading-snug px-1">
          {alt || 'Book Cover Unavailable'}
        </span>
        {author && (
          <span className="text-[9px] text-stone-400 line-clamp-1 mt-0.5 px-1">
            {author}
          </span>
        )}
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
