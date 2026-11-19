"""Learning-path discovery clients: LeetCode and YouTube.

Extracted from :mod:`app.learning.generator` (P1-10) with no behaviour change:
the LeetCode client and its hardcoded fallback bank, the YouTube Data API v3
client (single configured key), the ``SystemConfiguration``-backed search
result cache, and the pure-Python video quality heuristics.

Nothing here orchestrates a learning path; that stays in ``generator``.
"""
import datetime
import hashlib
import logging
import math
import re
import time
from typing import Any, Dict, List, Optional, Tuple

import httpx

from ..config import settings, INTERVIEW_CONFIG_V2
from ..db import SystemConfiguration

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# LeetCode
# ---------------------------------------------------------------------------

def get_fallback_leetcode_problems(weak_skills: List[str], experience_level: str) -> List[Dict[str, Any]]:
    """
    Returns standard, universally valid LeetCode problems as a robust fallback.
    """
    import random

    easy_probs = [
        {"title": "Two Sum", "platform": "LeetCode", "difficulty": "Easy", "url": "https://leetcode.com/problems/two-sum/"},
        {"title": "Valid Parentheses", "platform": "LeetCode", "difficulty": "Easy", "url": "https://leetcode.com/problems/valid-parentheses/"},
        {"title": "Merge Two Sorted Lists", "platform": "LeetCode", "difficulty": "Easy", "url": "https://leetcode.com/problems/merge-two-sorted-lists/"},
        {"title": "Best Time to Buy and Sell Stock", "platform": "LeetCode", "difficulty": "Easy", "url": "https://leetcode.com/problems/best-time-to-buy-and-sell-stock/"},
        {"title": "Valid Palindrome", "platform": "LeetCode", "difficulty": "Easy", "url": "https://leetcode.com/problems/valid-palindrome/"}
    ]

    medium_probs = [
        {"title": "Add Two Numbers", "platform": "LeetCode", "difficulty": "Medium", "url": "https://leetcode.com/problems/add-two-numbers/"},
        {"title": "Longest Substring Without Repeating Characters", "platform": "LeetCode", "difficulty": "Medium", "url": "https://leetcode.com/problems/longest-substring-without-repeating-characters/"},
        {"title": "3Sum", "platform": "LeetCode", "difficulty": "Medium", "url": "https://leetcode.com/problems/3sum/"},
        {"title": "Container With Most Water", "platform": "LeetCode", "difficulty": "Medium", "url": "https://leetcode.com/problems/container-with-most-water/"},
        {"title": "Group Anagrams", "platform": "LeetCode", "difficulty": "Medium", "url": "https://leetcode.com/problems/group-anagrams/"}
    ]

    hard_probs = [
        {"title": "Median of Two Sorted Arrays", "platform": "LeetCode", "difficulty": "Hard", "url": "https://leetcode.com/problems/median-of-two-sorted-arrays/"},
        {"title": "Merge k Sorted Lists", "platform": "LeetCode", "difficulty": "Hard", "url": "https://leetcode.com/problems/merge-k-sorted-lists/"},
        {"title": "Trapping Rain Water", "platform": "LeetCode", "difficulty": "Hard", "url": "https://leetcode.com/problems/trapping-rain-water/"},
        {"title": "Edit Distance", "platform": "LeetCode", "difficulty": "Hard", "url": "https://leetcode.com/problems/edit-distance/"},
        {"title": "Minimum Window Substring", "platform": "LeetCode", "difficulty": "Hard", "url": "https://leetcode.com/problems/minimum-window-substring/"}
    ]

    if experience_level == "senior":
        pool = medium_probs + hard_probs
    elif experience_level == "mid-level":
        pool = easy_probs + medium_probs
    else:
        pool = easy_probs

    return random.sample(pool, min(len(pool), 3))


def fetch_leetcode_problems_for_skills(weak_skills: List[str], experience_level: str) -> List[Dict[str, Any]]:
    """
    Fetches real LeetCode problems, filters them to match weak skills and experience levels.
    """
    import random

    try:
        response = httpx.get("https://leetcode.com/api/problems/algorithms/", timeout=10)
        if response.status_code != 200:
            return get_fallback_leetcode_problems(weak_skills, experience_level)
        data = response.json()
        pairs = data.get("stat_status_pairs", [])
    except Exception as e:
        logger.error("Error fetching LeetCode problems: %s", e)
        return get_fallback_leetcode_problems(weak_skills, experience_level)

    # Map experience level to allowed difficulties
    if experience_level == "senior":
        allowed_levels = [2, 3]  # Medium, Hard
    elif experience_level == "mid-level":
        allowed_levels = [1, 2]  # Easy, Medium
    else:
        allowed_levels = [1]  # Easy only for junior/students

    matched_problems = []

    # We want to select at least 1-2 questions per weak skill
    for skill in weak_skills:
        skill_lower = skill.lower().replace(" ", "-")
        # Find candidates
        candidates = []
        for p in pairs:
            if p.get("paid_only"):
                continue
            level = p.get("difficulty", {}).get("level", 1)
            if level not in allowed_levels:
                continue

            stat = p.get("stat", {})
            title = stat.get("question__title", "")
            slug = stat.get("question__title_slug", "")

            # Simple keyword match on slug/title
            if skill_lower in slug or any(word in slug for word in skill_lower.split("-")):
                candidates.append(p)

        # If no specific matches, fall back to matching any sub-words or general list
        if not candidates:
            # Let's search for partial words
            for p in pairs:
                if p.get("paid_only"):
                    continue
                level = p.get("difficulty", {}).get("level", 1)
                if level not in allowed_levels:
                    continue

                stat = p.get("stat", {})
                slug = stat.get("question__title_slug", "")
                if any(word in slug for word in skill_lower.split("-") if len(word) > 2):
                    candidates.append(p)

        # If still no candidates, pick a few random ones from general algorithms
        if not candidates:
            candidates = [p for p in pairs if not p.get("paid_only") and p.get("difficulty", {}).get("level", 1) in allowed_levels]

        if candidates:
            # Select up to 2 questions randomly for this skill
            selection = random.sample(candidates, min(len(candidates), 2))
            for p in selection:
                stat = p.get("stat", {})
                level = p.get("difficulty", {}).get("level", 1)
                diff_str = "Easy" if level == 1 else "Medium" if level == 2 else "Hard"
                prob = {
                    "title": stat.get("question__title"),
                    "platform": "LeetCode",
                    "difficulty": diff_str,
                    "url": f"https://leetcode.com/problems/{stat.get('question__title_slug')}/"
                }
                # Avoid duplicates
                if prob not in matched_problems:
                    matched_problems.append(prob)

    # Return up to 5 problems in total. If we have fewer than 3, pad with fallback problems to ensure value
    if len(matched_problems) < 3:
        fallbacks = get_fallback_leetcode_problems(weak_skills, experience_level)
        for fb in fallbacks:
            if fb not in matched_problems:
                matched_problems.append(fb)

    return matched_problems[:5]


# ---------------------------------------------------------------------------
# YouTube
# ---------------------------------------------------------------------------

TRUSTED_CHANNELS = {
    "freeCodeCamp.org",
    "CS50",
    "Fireship",
    "Traversy Media",
    "Corey Schafer",
    "Tech With Tim",
    "MIT OpenCourseWare",
    "Abdul Bari",
    "CodeWithHarry",
    "Jenny's Lectures CS IT",
    "Apna College",
    "Kunal Kushwaha"
}


def parse_iso8601_duration(duration_str: str) -> int:
    """
    Parses an ISO 8601 duration string (e.g., 'PT1H2M10S', 'PT14M33S', 'PT5M') into seconds using a clean regex.
    """
    if not duration_str:
        return 0
    pattern = re.compile(r'PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?')
    match = pattern.match(duration_str)
    if not match:
        return 0
    hours = int(match.group(1)) if match.group(1) else 0
    minutes = int(match.group(2)) if match.group(2) else 0
    seconds = int(match.group(3)) if match.group(3) else 0
    return hours * 3600 + minutes * 60 + seconds


# ---------------------------------------------------------------------------
# YouTube single key + result cache
#
# A single YOUTUBE_DATA_API_KEY serves video discovery. Successful search
# results are cached per query for YOUTUBE_CACHE_TTL_DAYS (memory first,
# SystemConfiguration second — no schema change). When the key is exhausted
# the caller keeps the existing LLM-template fallback, labelled with
# source=llm_generated.
# ---------------------------------------------------------------------------

class YouTubeQuotaExhausted(Exception):
    """Raised when the YouTube key is over quota/rate-limited (fall back)."""


def get_youtube_keys() -> List[str]:
    """Single configured YouTube key (YOUTUBE_DATA_API_KEY), if set."""
    key = settings.YOUTUBE_DATA_API_KEY
    return [key] if key else []


def _is_quota_error(status_code: int, text: str) -> bool:
    """True for YouTube quota/rate-limit responses (fall back to template)."""
    if status_code == 429:
        return True
    if status_code == 403:
        lowered = (text or "").lower()
        return any(m in lowered for m in ("quotaexceeded", "quota", "ratelimitexceeded"))
    return False


def youtube_cache_key(query: str) -> str:
    digest = hashlib.sha256(query.strip().lower().encode()).hexdigest()[:32]
    return f"yt_cache:{digest}"


_YOUTUBE_MEMORY_CACHE: Dict[str, Tuple[float, List[Dict[str, Any]]]] = {}


def _youtube_cache_ttl_seconds() -> float:
    return float(INTERVIEW_CONFIG_V2.get("YOUTUBE_CACHE_TTL_DAYS", 7)) * 86400.0


def load_youtube_cache(
    db,
    query: str,
    memory_cache: Optional[Dict[str, Tuple[float, List[Dict[str, Any]]]]] = None,
) -> Optional[List[Dict[str, Any]]]:
    """Return cached search results for (skill, query) when fresh, else None.

    Cache failures never raise — a miss just means a live search.
    ``memory_cache`` lets the orchestrator bind its own cache dict (the
    historical ``learning.generator._YOUTUBE_MEMORY_CACHE`` patch target).
    """
    now = time.time()
    cache = _YOUTUBE_MEMORY_CACHE if memory_cache is None else memory_cache
    try:
        hit = cache.get(query.strip().lower())
        if hit and hit[0] > now:
            return hit[1]
        row = db.query(SystemConfiguration).filter_by(key=youtube_cache_key(query)).first()
        if not row or not isinstance(row.value, dict):
            return None
        cached_at = row.value.get("cached_at")
        results = row.value.get("results")
        if not cached_at or not isinstance(results, list):
            return None
        age = (datetime.datetime.utcnow() - datetime.datetime.fromisoformat(cached_at)).total_seconds()
        if age > _youtube_cache_ttl_seconds():
            return None
        cache[query.strip().lower()] = (now + _youtube_cache_ttl_seconds(), results)
        return results
    except Exception as e:
        logger.warning("YouTube cache lookup failed for query '%s': %s", query, e)
        return None


def save_youtube_cache(
    db,
    query: str,
    videos: List[Dict[str, Any]],
    memory_cache: Optional[Dict[str, Tuple[float, List[Dict[str, Any]]]]] = None,
) -> None:
    """Persist search results for (skill, query); never raises."""
    cache = _YOUTUBE_MEMORY_CACHE if memory_cache is None else memory_cache
    try:
        cache[query.strip().lower()] = (time.time() + _youtube_cache_ttl_seconds(), videos)
        payload = {
            "query": query,
            "results": videos,
            "cached_at": datetime.datetime.utcnow().isoformat(),
        }
        row = db.query(SystemConfiguration).filter_by(key=youtube_cache_key(query)).first()
        if row:
            row.value = payload
        else:
            db.add(SystemConfiguration(
                key=youtube_cache_key(query),
                value=payload,
                description="Cached YouTube search results for learning-path generation (7d TTL)",
                category="cache",
            ))
        db.commit()
    except Exception as e:
        logger.warning("YouTube cache save failed for query '%s': %s", query, e)
        try:
            db.rollback()
        except Exception:
            pass


def search_youtube(query: str, api_key: str, max_results: int = 5) -> List[Dict[str, Any]]:
    """
    HTTP GET to YouTube Search using httpx.

    Raises YouTubeQuotaExhausted when the key is over quota/rate-limited so
    callers can use the LLM-template fallback. All other failures keep
    the historical behavior of returning [].
    """
    if not api_key:
        return []

    url = "https://www.googleapis.com/youtube/v3/search"
    params = {
        "part": "snippet",
        "q": query,
        "type": "video",
        "videoDuration": "medium",
        "order": "viewCount",
        "maxResults": max_results,
        "key": api_key
    }
    try:
        with httpx.Client() as client:
            response = client.get(url, params=params, timeout=10.0)
            if _is_quota_error(response.status_code, response.text):
                logger.warning("YouTube quota exhausted for a configured key (query='%s')", query)
                raise YouTubeQuotaExhausted(f"YouTube quota exhausted (status {response.status_code})")
            if response.status_code != 200:
                logger.error("YouTube search error: %s %s", response.status_code, response.text)
                return []

            data = response.json()
            videos = []
            for item in data.get("items", []):
                video_id = item.get("id", {}).get("videoId")
                if not video_id:
                    continue
                snippet = item.get("snippet", {})
                videos.append({
                    "video_id": video_id,
                    "title": snippet.get("title"),
                    "channel_title": snippet.get("channelTitle"),
                    "thumbnail_url": snippet.get("thumbnails", {}).get("high", {}).get("url") or snippet.get("thumbnails", {}).get("default", {}).get("url"),
                    "published_at": snippet.get("publishedAt")
                })
            return videos
    except YouTubeQuotaExhausted:
        raise
    except Exception as e:
        logger.error("Error calling YouTube search for query '%s': %s", query, e)
        return []


def fetch_video_stats(video_ids: List[str], api_key: str) -> Dict[str, Dict[str, Any]]:
    """
    One batched HTTP GET to YouTube videos using httpx.

    Raises YouTubeQuotaExhausted on quota/rate-limit responses (fall back);
    all other failures keep the historical behavior of returning {}.
    """
    if not api_key or not video_ids:
        return {}

    url = "https://www.googleapis.com/youtube/v3/videos"
    params = {
        "part": "statistics,contentDetails",
        "id": ",".join(video_ids),
        "key": api_key
    }
    try:
        with httpx.Client() as client:
            response = client.get(url, params=params, timeout=10.0)
            if _is_quota_error(response.status_code, response.text):
                logger.warning("YouTube quota exhausted fetching video stats")
                raise YouTubeQuotaExhausted(f"YouTube quota exhausted (status {response.status_code})")
            if response.status_code != 200:
                logger.error("YouTube videos fetch stats error: %s %s", response.status_code, response.text)
                return {}

            data = response.json()
            stats_map = {}
            for item in data.get("items", []):
                v_id = item.get("id")
                stats_map[v_id] = {
                    "view_count": int(item.get("statistics", {}).get("viewCount", 0)),
                    "like_count": int(item.get("statistics", {}).get("likeCount", 0)),
                    "duration_seconds": parse_iso8601_duration(item.get("contentDetails", {}).get("duration", ""))
                }
            return stats_map
    except YouTubeQuotaExhausted:
        raise
    except Exception as e:
        logger.error("Error fetching YouTube video stats: %s", e)
        return {}


def filter_and_rank_videos(
    videos: List[Dict[str, Any]],
    stats: Dict[str, Dict[str, Any]],
    trusted_channels: Optional[set] = None
) -> List[Dict[str, Any]]:
    """
    Pure Python. Merge each video stub with its stats, discard outliers, apply heuristics, and rank.
    """
    if trusted_channels is None:
        trusted_channels = TRUSTED_CHANNELS

    ranked = []
    for v in videos:
        v_id = v["video_id"]
        v_stats = stats.get(v_id, {"view_count": 0, "duration_seconds": 0, "like_count": 0})

        view_count = v_stats.get("view_count", 0)

        # Support both duration_seconds and duration_iso (via parsing duration_iso if duration_seconds is missing)
        duration_seconds = v_stats.get("duration_seconds", 0)
        if not duration_seconds and "duration_iso" in v_stats:
            duration_seconds = parse_iso8601_duration(v_stats["duration_iso"])

        channel_title = v.get("channel_title") or v.get("channel") or ""

        # Discard criteria
        if view_count < 50000 or duration_seconds < 600 or duration_seconds > 3600:
            # Skip if strict parameters aren't met
            continue

        score = math.log10(max(view_count, 1))

        # Recency bonus (last 730 days)
        try:
            pub_date = datetime.datetime.fromisoformat(v["published_at"].replace("Z", "+00:00"))
            age_days = (datetime.datetime.now(datetime.timezone.utc) - pub_date).days
            if age_days < 730:
                score += 0.5
        except Exception:
            pass

        # Trusted channel bonus
        if channel_title in trusted_channels:
            score += 1.5

        v_copy = v.copy()
        v_copy["score"] = score
        v_copy["view_count"] = view_count
        v_copy["duration_minutes"] = int(duration_seconds // 60)
        v_copy["url"] = f"https://www.youtube.com/watch?v={v_id}"
        ranked.append(v_copy)

    ranked.sort(key=lambda x: x["score"], reverse=True)
    return ranked
