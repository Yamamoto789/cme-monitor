"""Offline checks for the one-shot market-data gate. No real keys or network."""
import unittest
from unittest.mock import patch
import dom_access as gate


class LocalPermission(unittest.TestCase):
    marker = 'unit-test-not-a-real-key'
    def test_fail_closed(self):
        for responses in [[(200,b'[]')],[(429,b'')],[(401,b''),(401,b'')],[(401,b''),(302,b'')],
                          [(401,b''),(200,b'{}')],[(401,b''),(200,b'[]')],[(401,b''),(200,b'bad')]]:
            with self.subTest(responses=responses),patch.object(gate,'probe',side_effect=responses) as request:
                with self.assertRaises(gate.CheckFailed) as error:
                    gate.verify(self.marker)
                self.assertNotIn(self.marker,str(error.exception))
                self.assertEqual(request.call_count,len(responses))
        with patch.object(gate,'probe') as request:
            with self.assertRaises(gate.CheckFailed):
                gate.verify(self.marker+'\r\n')
            request.assert_not_called()

    def test_only_market_request_and_no_page_secret(self):
        with patch.object(gate.http.client,'HTTPSConnection') as client:
            response=client.return_value.getresponse.return_value
            type(response).status=property(lambda _:401 if client.return_value.request.call_count==1 else 200)
            response.read.return_value=b'[{"id":1,"time":1,"price":"1","qty":"1","isBuyerMaker":true}]'
            gate.verify(self.marker)
            self.assertEqual(client.call_args.args[0],'fapi.binance.com')
            req=client.return_value.request.call_args_list
            self.assertEqual(len(req),2)
            self.assertEqual(req[0].kwargs['headers'],{})
            self.assertEqual(req[1].kwargs['headers'],{'X-MBX-APIKEY':self.marker})
            self.assertEqual(req[1].args,('GET','/fapi/v1/historicalTrades?symbol=BTCUSDT&limit=1'))
        source=gate.TEMPLATE.read_text()
        local=gate.page(source,1000)
        self.assertIn('const deadline=29800000;',local)
        self.assertNotIn(self.marker,local)
        self.assertNotIn('X-MBX-APIKEY',local)
        self.assertNotIn('historicalTrades',local)


if __name__=='__main__':
    unittest.main()
