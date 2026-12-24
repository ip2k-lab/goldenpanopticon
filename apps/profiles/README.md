# Player avatars and stats links

`refresh.py` keeps a private cache of players' Steam avatars and their player number on the EotL
stats site. The API serves both from that cache, so visitors' browsers never contact Steam. If
there is no cache, the site shows initials.

## Run it

Write the Steam IDs of every currently published speaker to a file, one per line. Always use the
full list: an ID that is missing is removed from the cache.

```sh
python3 apps/profiles/refresh.py \
  --ids-file /private/eligible-steam-ids.txt \
  --cache-root /srv/tf2-voice-archive/profiles/avatars \
  --max-profiles 100 --max-seconds 300
```

Give the API the same folder, read-only, as `AVATAR_ROOT`. The cache must be a folder of its own.

## Limits

- Requests run one at a time, a second apart, over HTTPS, with no cookies, proxies or redirects.
- A run handles up to 100 profiles in 300 seconds. Run it again to continue.
- Avatars refresh after 7 days. Failures wait 6 hours and keep the older picture.
- Pictures older than 30 days are removed.
- Avatars come from Steam's public profile XML, which needs no key and may change.
- Logs contain counts only, never IDs or names.

## Checks

```sh
python3 -m unittest discover -s apps/profiles -p 'test_*.py'
```
