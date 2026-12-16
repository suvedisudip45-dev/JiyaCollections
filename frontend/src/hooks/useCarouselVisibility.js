import { useCallback, useEffect, useState } from "react";

const isDocumentVisible = () =>
  typeof document === "undefined" || document.visibilityState === "visible";

const useCarouselVisibility = () => {
  const [target, setTarget] = useState(null);
  const [isNearViewport, setIsNearViewport] = useState(false);
  const [hasBeenVisible, setHasBeenVisible] = useState(false);
  const [isPageVisible, setIsPageVisible] = useState(isDocumentVisible);
  const ref = useCallback((node) => setTarget(node), []);

  useEffect(() => {
    if (isNearViewport && isPageVisible) setHasBeenVisible(true);
  }, [isNearViewport, isPageVisible]);

  useEffect(() => {
    if (!target) return undefined;

    if (!("IntersectionObserver" in window)) {
      setIsNearViewport(true);
      return undefined;
    }

    const observer = new IntersectionObserver(([entry]) => {
      setIsNearViewport(entry.isIntersecting);
    });

    observer.observe(target);
    return () => observer.disconnect();
  }, [target]);

  useEffect(() => {
    if (typeof document === "undefined") return undefined;

    const updateVisibility = () => {
      setIsPageVisible(isDocumentVisible());
    };

    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, []);

  return {
    ref,
    element: target,
    isVisible: isNearViewport && isPageVisible,
    hasBeenVisible,
  };
};

export default useCarouselVisibility;
