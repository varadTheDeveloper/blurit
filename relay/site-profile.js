import {createHash} from 'node:crypto'
import {openFromCards} from './open-network.js'
import {followed} from './peer-book.js'

// A public profile names shareable routes only. A non-advertising publisher
// can supply verifiable posts without its invitation or address being listed.
export async function siteProfile(book,now=Date.now()){
  if(book.self.status!=='active'||book.self.issued>now||book.self.expires<=now)
    throw Error('Inactive site')
  const peers=followed(book,now)
  const cards=[book.self.card,...peers.filter(i=>i.share).map(i=>i.card)]
  const policy={
    expires:Math.min(book.self.expires,...peers.map(i=>i.expires)),
    readPins:peers.filter(i=>!i.share).map(i=>createHash('sha256').update(i.card.origin).digest('hex'))
  }
  return {...await openFromCards(cards,now),policy,preferred:book.self.card.entry,
    onion:false,static:true,seeds:cards.map(card=>card.entry)}
}
