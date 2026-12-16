import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import trial

class TrialTest(unittest.TestCase):
    def test_batch_time_and_short_links(self):
        sid,_,biz=trial.ACCOUNTS[0]
        k=lambda idx: trial.key(biz,123,idx)
        def post(i):
            return dict(mp_id=trial.feed_id(biz),title='新闻'+str(i),publish_time=150,
                        url=f'https://mp.weixin.qq.com/s?idx={i}&amp;__biz={biz}&mid=123&sn=random')
        with tempfile.TemporaryDirectory() as d,patch.object(trial,'STATE',Path(d)),patch.object(trial,'PAID',Path(d)/'paid'):
            trial.capture(sid,biz,[post(1)],180)
            trial.capture(sid,biz,[post(1),post(2),post(4),post(5)],220)
            trial.PAID.write_text('\n'.join(json.dumps([sid,t,150 if i!=5 else 95,'新闻'+str(i),biz if i!=4 else None,'123',str(i),None,i]) for t in [300,200] for i in range(1,6)))
            self.assertEqual(trial.report(100,400)[0][1:],[4,1,1,1,1])
            self.assertEqual(trial.report(100,210)[0][1:],[4,1,0,3,0])
            self.assertEqual(trial.matches({k(3):(200,150,'同名')},[(190,150,'同名',k(4))])[0][4],'未见')
    def test_no_other_source(self):
        sid,_,biz=trial.ACCOUNTS[0]
        with tempfile.TemporaryDirectory() as d,patch.object(trial,'STATE',Path(d)):
            trial.capture(sid,biz,[dict(mp_id='other',title='错误',publish_time=100)],200)
            self.assertEqual((Path(d)/(sid+'.jsonl')).read_text(),'')

if __name__=='__main__':
    unittest.main()
