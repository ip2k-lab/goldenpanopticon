import importlib.util
import json
import signal
import socket
import threading
import time
import types
import urllib.error
from pathlib import Path
import tempfile
import unittest

spec=importlib.util.spec_from_file_location('refresh',Path(__file__).with_name('refresh.py'))
r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)
ID='76561197960265729' # Synthetic only, no live fetches.
URL='https://avatars.steamstatic.com/'+'a'*40+'_full.jpg'
XML=f'<profile><steamID64>{ID}</steamID64><avatarFull><![CDATA[{URL}]]></avatarFull></profile>'.encode()
JPEG=b'\xff\xd8\xffsynthetic\xff\xd9'

class Tests(unittest.TestCase):
 def test_controlled_urls_and_identity(self):
  self.assertEqual(r.avatar_url(XML,ID),URL)
  fastly=URL.replace('avatars.steamstatic.com','avatars.fastly.steamstatic.com')
  self.assertEqual(r.avatar_url(XML.replace(URL.encode(),fastly.encode()),ID),fastly)
  for url in ['https://example.org/'+'a'*40+'_full.jpg',URL+'?q=x',URL.replace('https://','file://'),URL.replace('avatars.steamstatic.com','avatars.steamstatic.com:443'),'https://avatars.steamstatic.com/../../etc/passwd']:
   with self.assertRaises(ValueError):r.avatar_url(XML.replace(URL.encode(),url.encode()),ID)
  with self.assertRaises(ValueError):r.avatar_url(XML, '76561197960265730')
  with self.assertRaises(ValueError):r.avatar_url(b'<!DOCTYPE profile>'+XML,ID)
 def test_cache_resume_backoff_and_privacy(self):
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp);calls=[]
   def fetch(url,limit):calls.append(url);return XML if url.startswith('https://steamcommunity.com/') else JPEG
   self.assertEqual(r.refresh([ID],root,fetcher=fetch,pause=0)['refreshed'],1)
   self.assertEqual(len(calls),3) # Steam XML, avatar, EotL search (unmatched here)
   self.assertEqual(r.refresh([ID],root,fetcher=fetch,pause=0)['skipped'],1)
   self.assertEqual(len(calls),3)
   self.assertNotIn('avatarFull',(root/f'{ID}.json').read_text())
   self.assertNotIn('steamcommunity',(root/f'{ID}.json').read_text())
   r.refresh([],root,fetcher=fetch,pause=0)
   self.assertFalse((root/f'{ID}.jpg').exists())
 def test_failure_negative_cache_and_non_jpeg(self):
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp)
   fetch=lambda url,limit:XML if 'steamcommunity.com' in url else b'<svg/>'
   self.assertEqual(r.refresh([ID],root,fetcher=fetch,pause=0)['failed'],1)
   self.assertFalse((root/f'{ID}.jpg').exists())
   self.assertEqual(r.refresh([ID],root,fetcher=fetch,pause=0)['skipped'],1)
 def test_operator_retry_only_bypasses_failed_entries(self):
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp)
   bad=lambda url,limit:XML if 'steamcommunity.com' in url else b'<svg/>'
   good=lambda url,limit:XML if 'steamcommunity.com' in url else JPEG
   self.assertEqual(r.refresh([ID],root,fetcher=bad,pause=0)['failed'],1)
   self.assertEqual(r.refresh([ID],root,fetcher=good,pause=0)['skipped'],1)
   self.assertEqual(r.refresh([ID],root,fetcher=good,pause=0,retry_unavailable=True)['refreshed'],1)
   self.assertEqual(r.refresh([ID],root,fetcher=good,pause=0,retry_unavailable=True)['skipped'],1)
 def test_no_redirect(self):
  self.assertIsNone(r.NoRedirect().redirect_request(None,None,None,None,None,None))
 def test_unmarked_directory_is_not_swept(self):
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp);owner=root/"owner.txt";owner.write_text("keep")
   with self.assertRaises(ValueError):r.refresh([],root,pause=0)
   self.assertEqual(owner.read_text(),"keep")
 def test_bounds(self):
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   with self.assertRaises(ValueError):r.refresh([ID],Path(tmp),max_profiles=101,pause=0)
   self.assertIsNone(r.canonical_id('76561197960265728'))
   self.assertEqual(r.canonical_id('76561202255233023'),'76561202255233023')

EID='76561198000000002' # Synthetic: account 39734274, so the first cell reads 0:19867137.
CELL='0:19867137'
def row(cell=CELL,number=987654321,links=1):
 link=f'<a href="/hlstats.php?mode=playerinfo&amp;player={number}"><span class="hlstats-name">Synthetic&nbsp;</span></a>'
 return (f'<tr><td class="nowrap left">{cell}</td><td class="left"><span class="hlstats-flag"></span>{link*links}</td>'
         f'<td class="left">Team Fortress 2</td><td class="nowrap left">{number}</td></tr>')
def page(*rows):
 return ('<html><table><tr><th>ID</th><th>Name</th></tr>'+''.join(rows)+'</table>'
         '<a href="/hlstats.php?mode=playerinfo&amp;player=99">footer</a></html>').encode()
EXML=XML.replace(ID.encode(),EID.encode())
DROP=object()

class EotlTests(unittest.TestCase):
 def run_refresh(self,root,search,ids=(EID,),**options):
  calls=[]
  def fetch(url,limit):
   calls.append((url,limit))
   if url.startswith('https://steamcommunity.com/'):return EXML
   if url.startswith('https://limoncellostats.com/'):return search(url,limit)
   return JPEG
  return r.refresh(list(ids),root,fetcher=fetch,pause=0,**options),calls
 def meta(self,root):return json.loads((root/f'{EID}.json').read_text())
 def test_account_cell(self):
  account=int(EID)-76561197960265728
  self.assertEqual(f'{account%2}:{account//2}',CELL)
 def test_resolved(self):
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp)
   counts,calls=self.run_refresh(root,lambda url,limit:page(row()))
   self.assertEqual((counts['refreshed'],counts['eotl_resolved'],counts['eotl_failed']),(1,1,0))
   self.assertEqual(calls[-1],(f'https://limoncellostats.com/hlstats.php?mode=search&q={EID}&st=uniqueid&game=tf',512*1024))
   m=self.meta(root);self.assertEqual(m['status'],'cached');self.assertEqual(m['eotl_player'],987654321)
   text=(root/f'{EID}.json').read_text()
   self.assertNotIn('Synthetic',text);self.assertNotIn('hlstats',text)
 def test_parser_rejects_ambiguous_or_foreign_rows(self):
  self.assertEqual(r.eotl_player(page(row()),EID),987654321)
  for bad in [page(),page(row(),row(number=4343)),page(row(cell='1:19867137')),page(row(cell='0:198671370')),
              page(row(links=2)),page(row(links=0)),page(row(number=0)),
              page(row()).replace(b'player=987654321"',b'player=12345678901"'),
              page(row()).replace(b'&amp;player',b'&player')]:
   self.assertIsNone(r.eotl_player(bad,EID))
  self.assertIsNone(r.eotl_player(page(row()),ID))
  self.assertIsNone(r.eotl_player(page(row())+b' '*(512*1024),EID))
 def test_zero_two_and_mismatched_rows_store_nothing(self):
  for body in [page(),page(row(),row(number=4343)),page(row(cell='1:19867137'))]:
   with self.subTest(body=body[:40]),tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
    root=Path(tmp)
    counts,_=self.run_refresh(root,lambda url,limit:body)
    self.assertEqual((counts['refreshed'],counts['eotl_unmatched']),(1,1))
    m=self.meta(root);self.assertEqual(m['status'],'cached');self.assertNotIn('eotl_player',m)
 def test_oversized_and_fetch_errors_keep_avatar_cached(self):
  def oversized(url,limit):
   self.assertEqual(limit,512*1024);raise ValueError('response size')
  def refused(url,limit):raise urllib.error.URLError('refused')
  def socket_timeout(url,limit):raise TimeoutError('timed out')
  for search in [oversized,refused,socket_timeout]:
   with self.subTest(search=search.__name__),tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
    root=Path(tmp)
    counts,_=self.run_refresh(root,search)
    self.assertEqual((counts['refreshed'],counts['failed'],counts['eotl_failed']),(1,0,1))
    m=self.meta(root);self.assertEqual(m['status'],'cached');self.assertNotIn('eotl_player',m)
    self.assertEqual((root/f'{EID}.jpg').read_bytes(),JPEG)
 def due(self,root,**changes):
  m=self.meta(root);m['next_attempt']=0;m.update(changes)
  for key,value in list(m.items()):
   if value is DROP:del m[key]
  (root/f'{EID}.json').write_text(json.dumps(m))
 def test_failed_lookup_is_retried_at_next_refresh(self):
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp)
   self.run_refresh(root,lambda url,limit:(_ for _ in ()).throw(ValueError('response size')))
   self.due(root)
   counts,_=self.run_refresh(root,lambda url,limit:page(row()))
   self.assertEqual(counts['eotl_resolved'],1);self.assertEqual(self.meta(root)['eotl_player'],987654321)
 def test_weekly_revalidation(self):
  cases=[('resolved to a new number',lambda url,limit:page(row(number=5151)),5151,'eotl_resolved'),
         ('same number',lambda url,limit:page(row()),987654321,'eotl_resolved'),
         ('zero rows',lambda url,limit:page(),None,'eotl_unmatched'),
         ('ambiguous',lambda url,limit:page(row(),row(number=5151)),None,'eotl_unmatched'),
         ('fetch failed',lambda url,limit:(_ for _ in ()).throw(urllib.error.URLError('refused')),987654321,'eotl_failed')]
  for name,search,expected,count in cases:
   with self.subTest(name),tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
    root=Path(tmp)
    self.run_refresh(root,lambda url,limit:page(row()))
    self.assertEqual(self.meta(root)['eotl_player'],987654321)
    self.due(root)
    counts,calls=self.run_refresh(root,search)
    self.assertEqual((counts['refreshed'],counts[count]),(1,1))
    self.assertEqual(sum('limoncellostats' in url for url,_ in calls),1)
    m=self.meta(root);self.assertEqual(m['status'],'cached');self.assertEqual(m.get('eotl_player'),expected)
 def test_lookup_skipped_near_budget_end_keeps_number(self):
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp)
   self.run_refresh(root,lambda url,limit:page(row()))
   self.due(root)
   def must_not_search(url,limit):raise AssertionError('looked up with under 40 s left')
   counts,calls=self.run_refresh(root,must_not_search,max_seconds=30)
   self.assertEqual((counts['refreshed'],counts['eotl_skipped'],counts['eotl_failed']),(1,1,0))
   self.assertFalse(any('limoncellostats' in url for url,_ in calls))
   self.assertEqual(self.meta(root)['eotl_player'],987654321)
 def test_avatar_outage_keeps_number(self):
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp)
   self.run_refresh(root,lambda url,limit:page(row()))
   self.due(root)
   bad=lambda url,limit:EXML if 'steamcommunity.com' in url else b'<svg/>'
   self.assertEqual(r.refresh([EID],root,fetcher=bad,pause=0)['failed'],1)
   m=self.meta(root);self.assertEqual((m['status'],m['eotl_player']),('unavailable',987654321))
 def test_invalid_previous_number_is_never_kept(self):
  for previous in [0,-1,1.5,'987654321',True,10**10,None]:
   with self.subTest(previous=previous),tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
    root=Path(tmp)
    self.run_refresh(root,lambda url,limit:page())
    self.due(root,eotl_player=previous)
    counts,_=self.run_refresh(root,lambda url,limit:(_ for _ in ()).throw(urllib.error.URLError('refused')))
    self.assertEqual(counts['eotl_failed'],1);self.assertNotIn('eotl_player',self.meta(root))
 def test_metadata_size_bound(self):
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp)
   self.run_refresh(root,lambda url,limit:page(row(number=9999999999)))
   size=(root/f'{EID}.json').stat().st_size
   self.assertLessEqual(size,r.MAX_METADATA);self.assertEqual(self.meta(root)['eotl_player'],9999999999)

class EotlDeadlineTests(unittest.TestCase):
 """The avatar is stored before the lookup, so no lookup problem can cost it."""
 def setUp(self):
  self.previous=signal.signal(signal.SIGALRM,self.expired)
 def tearDown(self):
  signal.setitimer(signal.ITIMER_REAL,0);signal.signal(signal.SIGALRM,self.previous)
 @staticmethod
 def expired(*_):raise TimeoutError('refresh deadline') # as main() does
 def test_run_deadline_during_lookup_keeps_avatar(self):
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp)
   def fetch(url,limit):
    if url.startswith('https://steamcommunity.com/'):return EXML
    if 'limoncellostats' in url:time.sleep(5);return page(row())
    return JPEG
   signal.setitimer(signal.ITIMER_REAL,0.2)
   counts=r.refresh([EID],root,max_seconds=60,fetcher=fetch,pause=0)
   self.assertEqual((counts['refreshed'],counts['failed'],counts['eotl_failed']),(1,0,1))
   self.assertEqual((root/f'{EID}.jpg').read_bytes(),JPEG)
   m=json.loads((root/f'{EID}.json').read_text());self.assertEqual(m['status'],'cached');self.assertNotIn('eotl_player',m)
 def test_run_deadline_during_avatar_fails_that_profile_only(self):
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp)
   def fetch(url,limit):
    if url.startswith('https://steamcommunity.com/'):return EXML
    time.sleep(5);return JPEG
   signal.setitimer(signal.ITIMER_REAL,0.2)
   counts=r.refresh([EID],root,max_seconds=60,fetcher=fetch,pause=0)
   self.assertEqual((counts['refreshed'],counts['failed']),(0,1))
   self.assertEqual(json.loads((root/f'{EID}.json').read_text())['status'],'unavailable')

class TricklingServer:
 """Loopback HTTP server that sends its body (or, with headers=True, its status line and
 headers) one byte at a time, each byte well inside the socket timeout."""
 def __init__(self,delay=0.4,body=b'<html></html>',headers=False):
  self.server=socket.socket();self.server.bind(('127.0.0.1',0));self.server.listen(4)
  self.url=f'http://127.0.0.1:{self.server.getsockname()[1]}/';self.delay=delay;self.body=body;self.headers=headers
  self.finished=threading.Event()
  threading.Thread(target=self.serve,daemon=True).start()
 def serve(self):
  try:
   while True:
    client,_=self.server.accept()
    with client:
     client.recv(65536)
     head=b'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: %d\r\n\r\n'%len(self.body)
     for part,slow in ((head,self.headers),(self.body,not self.headers)):
      if slow:
       for byte in part:
        time.sleep(self.delay);client.sendall(bytes([byte]))
      else:client.sendall(part)
     self.finished.set()
  except OSError:
   pass
 def close(self):self.server.close()

class EotlBoundsTests(unittest.TestCase):
 def test_trickling_body_is_cut_off_by_total_time(self):
  server=TricklingServer();self.addCleanup(server.close)
  started=time.monotonic()
  with self.assertRaises(TimeoutError):r.fetch(server.url,r.MAX_EOTL_PAGE,timeout=1,total=1)
  self.assertLess(time.monotonic()-started,2.5) # the whole body would take 5.2 s
 def test_trickling_lookup_keeps_avatar(self):
  server=TricklingServer();self.addCleanup(server.close)
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp);started=time.monotonic()
   fetch=lambda url,limit:EXML if url.startswith('https://steamcommunity.com/') else JPEG
   counts=r.refresh([EID],root,fetcher=fetch,pause=0,eotl_fetcher=lambda url,limit:r.fetch(server.url,limit,timeout=1,total=1))
   self.assertLess(time.monotonic()-started,2.5)
   self.assertEqual((counts['refreshed'],counts['eotl_failed']),(1,1))
   self.assertEqual(json.loads((root/f'{EID}.json').read_text())['status'],'cached')
 def test_trickling_headers_are_cut_off_by_wall_clock(self):
  # 66 header bytes at 0.2 s each: every read is inside the socket timeout, the whole is 13 s.
  server=TricklingServer(delay=0.2,headers=True);self.addCleanup(server.close)
  started=time.monotonic()
  with self.assertRaises(TimeoutError):r.fetch(server.url,r.MAX_EOTL_PAGE,timeout=1,total=1)
  self.assertLess(time.monotonic()-started,2)
 def test_real_lookup_bounds_hold_against_trickling_headers(self):
  server=TricklingServer(delay=0.5,headers=True);self.addCleanup(server.close) # 33 s in all
  started=time.monotonic()
  with self.assertRaises(TimeoutError):r.fetch_eotl(server.url,r.MAX_EOTL_PAGE)
  self.assertLess(time.monotonic()-started,r.EOTL_TOTAL+1)
 def test_header_trickling_lookup_keeps_avatar_and_late_result_is_dropped(self):
  # The stalled response would resolve the player once it finishes at about 2.6 s.
  server=TricklingServer(delay=0.04,body=page(row()),headers=True);self.addCleanup(server.close)
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp);started=time.monotonic()
   fetch=lambda url,limit:EXML if url.startswith('https://steamcommunity.com/') else JPEG
   counts=r.refresh([EID],root,fetcher=fetch,pause=0,eotl_fetcher=lambda url,limit:r.fetch(server.url,limit,timeout=1,total=1))
   self.assertLess(time.monotonic()-started,2)
   self.assertEqual((counts['refreshed'],counts['eotl_failed'],counts['eotl_resolved']),(1,1,0))
   metadata=root/f'{EID}.json';before=metadata.read_bytes()
   self.assertTrue(server.finished.wait(10),'the stalled response did finish')
   time.sleep(0.2)
   self.assertEqual(metadata.read_bytes(),before)
   self.assertNotIn('eotl_player',json.loads(before));self.assertEqual(json.loads(before)['status'],'cached')
   self.assertEqual((root/f'{EID}.jpg').read_bytes(),JPEG)
 def test_errors_from_the_worker_reach_the_caller(self):
  server=TricklingServer(delay=0.001);self.addCleanup(server.close)
  with self.assertRaises(ValueError):r.fetch(server.url,4,timeout=1,total=5)
  with self.assertRaises(urllib.error.URLError):r.fetch('http://127.0.0.1:9/',4,timeout=1,total=5)
 def test_eotl_bounds(self):
  self.assertEqual((r.EOTL_TIMEOUT,r.EOTL_TOTAL,r.EOTL_RESERVE,r.EOTL_MAX_FAILURES),(4,10,40,2))
 def test_body_within_total_time_is_returned(self):
  server=TricklingServer(delay=0.01);self.addCleanup(server.close)
  self.assertEqual(r.fetch(server.url,r.MAX_EOTL_PAGE,timeout=1,total=5),b'<html></html>')
  with self.assertRaises(ValueError):r.fetch(server.url,4,timeout=1,total=5)

class EotlBreakerTests(unittest.TestCase):
 IDS=[str(int(EID)+2*i) for i in range(5)]
 def run_with(self,search):
  calls=[]
  def fetch(url,limit):
   if url.startswith('https://steamcommunity.com/'):
    return XML.replace(ID.encode(),url.split('/profiles/')[1].split('?')[0].encode())
   if 'limoncellostats' in url:calls.append(url);return search()
   return JPEG
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   return r.refresh(self.IDS,Path(tmp),fetcher=fetch,pause=0),calls
 def test_two_failures_open_the_breaker(self):
  def refused():raise urllib.error.URLError('refused')
  def oversized():raise ValueError('response size')
  def timed_out():raise TimeoutError('timed out')
  for failure in [refused,oversized,timed_out]:
   with self.subTest(failure.__name__):
    counts,calls=self.run_with(failure)
    self.assertEqual((counts['refreshed'],counts['eotl_failed'],counts['eotl_skipped']),(5,2,3))
    self.assertEqual(len(calls),2)
 def test_two_slow_answers_open_the_breaker_and_keep_their_results(self):
  clock=[0.0];real=r.time
  r.time=types.SimpleNamespace(monotonic=lambda:clock[0],time=real.time,sleep=real.sleep)
  self.addCleanup(setattr,r,'time',real)
  def slow():clock[0]+=r.EOTL_TIMEOUT+1;return page()
  counts,calls=self.run_with(slow)
  self.assertEqual((counts['refreshed'],counts['eotl_unmatched'],counts['eotl_slow'],counts['eotl_failed'],counts['eotl_skipped']),(5,2,2,0,3))
  self.assertEqual(len(calls),2)
  def quick():clock[0]+=r.EOTL_TIMEOUT-1;return page()
  counts,calls=self.run_with(quick)
  self.assertEqual((counts['eotl_unmatched'],counts['eotl_slow'],counts['eotl_skipped']),(5,0,0))
 def test_slow_answer_is_still_stored(self):
  clock=[0.0];real=r.time
  r.time=types.SimpleNamespace(monotonic=lambda:clock[0],time=real.time,sleep=real.sleep)
  self.addCleanup(setattr,r,'time',real)
  def slow():clock[0]+=r.EOTL_TIMEOUT+1;return page(row())
  with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
   root=Path(tmp)
   def fetch(url,limit):
    if url.startswith('https://steamcommunity.com/'):return EXML
    return slow() if 'limoncellostats' in url else JPEG
   counts=r.refresh([EID],root,fetcher=fetch,pause=0)
   self.assertEqual((counts['eotl_resolved'],counts['eotl_slow']),(1,1))
   self.assertEqual(json.loads((root/f'{EID}.json').read_text())['eotl_player'],987654321)
 def test_unmatched_pages_do_not_open_the_breaker(self):
  counts,calls=self.run_with(lambda:page())
  self.assertEqual((counts['refreshed'],counts['eotl_unmatched'],counts['eotl_skipped']),(5,5,0))
  self.assertEqual(len(calls),5)
 def test_blackholed_eotl_costs_about_no_avatars(self):
  # Simulated clock: Steam answers in 0.4 s per profile, the pause is 1 s, and a blackholed
  # EotL burns the full 8 s socket timeout before failing.
  clock=[0.0]
  real=r.time
  r.time=types.SimpleNamespace(monotonic=lambda:clock[0],time=lambda:real.time()+clock[0],sleep=lambda s:clock.__setitem__(0,clock[0]+s))
  self.addCleanup(setattr,r,'time',real)
  ids=[str(int(EID)+2*i) for i in range(150)]
  def run(eotl):
   clock[0]=0.0
   def fetch(url,limit):
    if url.startswith('https://steamcommunity.com/'):
     clock[0]+=0.3;return XML.replace(ID.encode(),url.split('/profiles/')[1].split('?')[0].encode())
    clock[0]+=0.1;return JPEG
   with tempfile.TemporaryDirectory(dir=Path(__file__).parent) as tmp:
    return r.refresh(ids,Path(tmp),max_seconds=200,fetcher=fetch,pause=1.0,eotl_fetcher=eotl),clock[0]
  def instant(url,limit):return page()
  def blackholed(url,limit):clock[0]+=8;raise TimeoutError('timed out')
  baseline,_=run(instant);degraded,_=run(blackholed)
  self.assertEqual(degraded['eotl_failed'],2)
  self.assertGreaterEqual(degraded['refreshed'],baseline['refreshed']-12) # 16 s at 1.4 s per profile
  self.assertGreater(degraded['refreshed'],100*0.8)

if __name__=='__main__':unittest.main()
